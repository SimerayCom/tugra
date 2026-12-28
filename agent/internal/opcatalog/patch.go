package opcatalog

import (
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

// patchCheckScript is the hub's wrapHostExec(buildCheckScript(), { deadlineSec: 100, killSec: 5 }) (apps/hub-api
// src/server-ops/patch-script.ts), byte for byte: the read-only OS update check in the host's namespaces. The hub's test fails when its
// builder no longer makes exactly this file, so the two cannot drift apart.
//
//go:embed scripts/patch-check.sh
var patchCheckScript string

// patchApplyJSON holds the TEMPLATES of the hub's apply builders (patchApplyTemplates in apps/hub-api src/server-ops/patch-apply-op.ts),
// generated from them and checked byte for byte by the hub's test: the package manager's script per kind, the unit's runner, the run script
// per guard and the host-exec wrapper, with @@TOKEN@@ placeholders where a value goes. Every value is validated here before it is put in.
//
//go:embed scripts/patch-apply.json
var patchApplyJSON []byte

type patchApplyTemplates struct {
	Prelude string            `json:"prelude"`
	Inner   map[string]string `json:"inner"`
	Runner  string            `json:"runner"`
	Run     map[string]string `json:"run"`
	Wrap    string            `json:"wrap"`
}

var (
	patchApplyOnce sync.Once
	patchApplyTpl  patchApplyTemplates
	patchApplyErr  error
)

func patchTemplates() (patchApplyTemplates, error) {
	patchApplyOnce.Do(func() {
		patchApplyErr = json.Unmarshal(patchApplyJSON, &patchApplyTpl)
		if patchApplyErr == nil {
			for _, k := range []string{"all", "except-engine", "one", "phased"} {
				if patchApplyTpl.Inner[k] == "" {
					patchApplyErr = fmt.Errorf("patch.apply templates: no %s script", k)
				}
			}
			for _, k := range []string{"all", "except-engine", "one"} {
				if patchApplyTpl.Run[k] == "" {
					patchApplyErr = fmt.Errorf("patch.apply templates: no %s run script", k)
				}
			}
			if patchApplyTpl.Runner == "" || patchApplyTpl.Wrap == "" || patchApplyTpl.Prelude == "" {
				patchApplyErr = fmt.Errorf("patch.apply templates: incomplete")
			}
		}
	})
	return patchApplyTpl, patchApplyErr
}

// fixedJSON holds scripts that take no argument (all read-only but reboot.start, which arms the reboot after a fixed delay, and the ssh.kex-* that change Tugra's own sshd drop-in), exactly as the hub's builders make them (fixedOpScripts in apps/hub-api
// src/server-ops/fixed-ops.ts generates this file and checks it): the server scans, the GPU probe, the reboot, the running services, the container list, what a cleanup would remove, the volumes, the swarm's own state and the SSH key exchanges.
//
//go:embed scripts/fixed.json
var fixedJSON []byte

var (
	fixedOnce    sync.Once
	fixedScripts map[string]string
)

// FixedOps are the operations of fixed.json, in a stable order.
var FixedOps = []string{"scan.docker", "scan.host", "gpu.probe", "reboot.boot-id", "reboot.state", "reboot.preflight", "reboot.start", "patch.running-services", "container.list", "cleanup.preview", "cleanup.preview-volumes", "cleanup.journal-usage", "cleanup.logs-usage", "cleanup.volumes", "volume.list", "volume.sizes", "swarm.info", "swarm.proxy-status", "swarm.classic-proxy", "ssh.kex-read", "ssh.kex-trial", "ssh.kex-keep", "ssh.kex-undo"}

func fixedScript(op string) (string, bool) {
	fixedOnce.Do(func() {
		if err := json.Unmarshal(fixedJSON, &fixedScripts); err != nil {
			fixedScripts = map[string]string{}
		}
	})
	s, ok := fixedScripts[op]
	return s, ok && s != ""
}

// TemplateVersions are the short SHA-256 of the hub-made scripts this agent carries, per operation: advertised as `opv:<op>:<hash>`, so a hub
// sends the operation only while its own builders still make exactly these (a later hub change to them goes as the signed script instead).
func TemplateVersions() map[string]string {
	h := func(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:])[:12] }
	out := map[string]string{"patch.apply": h(patchApplyJSON), "patch.check": h([]byte(patchCheckScript))}
	for _, op := range FixedOps {
		if s, ok := fixedScript(op); ok {
			out[op] = h([]byte(s))
		}
	}
	for _, op := range TemplateOps {
		if t, ok := template(op); ok {
			out[op] = t.version()
		}
	}
	return out
}

// pkgRe mirrors PKG_RE and runIDRe mirrors RUN_ID_RE (apps/hub-api src/server-ops/patch-script.ts).
var (
	pkgRe   = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9._+-]*[A-Za-z0-9._+])?$`)
	runIDRe = regexp.MustCompile(`^[a-f0-9]{8,32}$`)
)

// patchApply builds one apply attach: what patchApplyScript (patch-apply-op.ts) makes from the same arguments.
func patchApply(args map[string]string) (string, error) {
	kind := args["kind"]
	needPkg := kind == "one" || kind == "phased"
	switch kind {
	case "all", "except-engine":
		if err := only(args, "kind", "id", "unitSec", "lines", "remainSec", "killSec"); err != nil {
			return "", err
		}
	case "one", "phased":
		if err := only(args, "kind", "pkg", "id", "unitSec", "lines", "remainSec", "killSec"); err != nil {
			return "", err
		}
	default:
		return "", fmt.Errorf("argument \"kind\" must be all, except-engine, one or phased")
	}
	pkg := args["pkg"]
	if needPkg && !pkgRe.MatchString(pkg) {
		return "", fmt.Errorf("argument \"pkg\" is not a package name")
	}
	id := args["id"]
	if !runIDRe.MatchString(id) {
		return "", fmt.Errorf("argument \"id\" must be 8 to 32 lowercase hex digits")
	}
	unitSec, err := intIn(args, "unitSec", 1, 86400)
	if err != nil {
		return "", err
	}
	lines, err := intIn(args, "lines", 0, 1000000000)
	if err != nil {
		return "", err
	}
	remainSec, err := intIn(args, "remainSec", 1, 90000)
	if err != nil {
		return "", err
	}
	killSec, err := intIn(args, "killSec", 1, 300)
	if err != nil {
		return "", err
	}
	tpl, err := patchTemplates()
	if err != nil {
		return "", err
	}
	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	inner := strings.ReplaceAll(tpl.Inner[kind], "@@PKG@@", pkg)
	runner := strings.NewReplacer("@@ID@@", id, "@@DEADLINE@@", strconv.Itoa(unitSec)).Replace(tpl.Runner)
	guard := kind
	if kind == "phased" {
		guard = "one"
	}
	run := strings.NewReplacer(
		"@@INNER_B64@@", b64(inner),
		"@@RUNNER_B64@@", b64(runner),
		"@@ID@@", id,
		"@@DEADLINE@@", strconv.Itoa(unitSec),
		"@@LINES@@", strconv.Itoa(lines),
		"@@PKG@@", pkg,
	).Replace(tpl.Run[guard])
	out := strings.NewReplacer(
		"@@PAYLOAD_B64@@", b64(tpl.Prelude+run),
		"@@REMAIN@@", strconv.Itoa(remainSec),
		"@@KILL@@", strconv.Itoa(killSec),
	).Replace(tpl.Wrap)
	if strings.Contains(out, "@@") {
		return "", fmt.Errorf("patch.apply templates: a placeholder was left unfilled")
	}
	return out, nil
}
