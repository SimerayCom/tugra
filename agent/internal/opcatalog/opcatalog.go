// Package opcatalog is the agent's closed catalog of operations (protocol v3, "op" frames). The hub names an operation and its arguments;
// the script that runs is built HERE, from validated arguments, so a hub (or anyone holding its key) can ask only for what the catalog
// knows. An unknown operation or an argument outside its rule is refused before anything runs.
//
// Each operation's script is byte-for-byte the one the hub's own builder makes for the same arguments (the golden cases in
// packages/shared/fixtures/op-<name>.json are checked by both test suites), so moving a call from a signed script to an op changes nothing
// on the server.
package opcatalog

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// Ops lists the operations this agent knows (advertised as op:<name> features). New ones go at the end: a hub reads a bounded list and drops the rest.
var Ops = []string{"cleanup.prune", "images.remove", "docker.disk-usage", "host.journal-vacuum", "patch.check", "patch.apply", "proxy.status", "proxy.stop", "proxy.restart", "proxy.logs", "app.start", "app.stop", "app.restart", "builder.prune", "docker.running-count", "scan.docker", "scan.host", "gpu.probe", "reboot.boot-id", "reboot.state", "reboot.preflight", "reboot.start", "patch.running-services", "container.list", "container.start", "container.stop", "container.restart", "container.remove", "test.start", "test.status", "test.logs", "test.stop", "test.cleanup",
	"cleanup.preview", "cleanup.preview-volumes", "cleanup.journal-usage", "cleanup.logs-usage", "volume.list", "volume.sizes", "swarm.info", "swarm.proxy-status", "swarm.classic-proxy",
	"volume.remove", "container.health", "image.packages", "service.ps", "service.scale", "service.restart", "service.remove", "service.logs", "service.task-container",
	"ssh.kex-read", "ssh.kex-trial", "ssh.kex-keep", "ssh.kex-undo",
	"cleanup.volumes", "cleanup.volume-remove"}

// CatalogOnlyCapabilities are the capabilities whose every command has an operation here, so a server can refuse signed scripts under them
// (config.LoadCatalogOnly). A capability joins the list when its last script did.
var CatalogOnlyCapabilities = []string{"cleanup"}

// Build returns the shell script of `op` for its arguments (a JSON object of strings, exactly as signed), or an error.
func Build(op, argsJSON string) (string, error) {
	var args map[string]string
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("op %s: arguments are not a JSON object of strings", op)
	}
	if t, ok := template(op); ok {
		s, err := t.fill(args)
		if err != nil {
			return "", fmt.Errorf("op %s: %w", op, err)
		}
		return s, nil
	}
	if slices.Contains(FixedOps, op) {
		// no arguments: the hub-made script the agent carries (fixed.json); all read-only but reboot.start and the ssh.kex-* that change Tugra's own sshd drop-in
		if err := only(args); err != nil {
			return "", err
		}
		if s, ok := fixedScript(op); ok {
			return s, nil
		}
		return "", fmt.Errorf("operation %s is not carried by this agent", op)
	}
	switch op {
	case "cleanup.prune":
		return cleanupPrune(args)
	case "images.remove":
		return imagesRemove(args)
	case "patch.apply":
		return patchApply(args)
	// the classic proxy (apps/hub-api src/deploy/deploy-script.ts buildProxy*Script): its name is fixed, never an argument
	case "proxy.status":
		if err := only(args); err != nil {
			return "", err
		}
		return "docker inspect -f '{{.State.Status}}' tugra-proxy 2>/dev/null || echo absent", nil
	case "proxy.stop":
		if err := only(args); err != nil {
			return "", err
		}
		return "docker stop tugra-proxy", nil
	case "proxy.restart":
		if err := only(args); err != nil {
			return "", err
		}
		return "docker restart tugra-proxy", nil
	// a classic app's container (deploy-script.ts buildStartScript / buildStopScript / buildRestartScript): tugra_<app id>
	case "app.start", "app.stop", "app.restart":
		if err := only(args, "app"); err != nil {
			return "", err
		}
		id := args["app"]
		if !appIDRe.MatchString(id) {
			return "", fmt.Errorf("argument \"app\" is not an app id")
		}
		switch op {
		case "app.start":
			return "docker start tugra_" + id, nil
		case "app.stop":
			return "docker stop tugra_" + id + " 2>/dev/null || true", nil
		default:
			return "docker restart tugra_" + id, nil
		}
	case "container.start", "container.stop", "container.restart", "container.remove":
		return containerAction(strings.TrimPrefix(op, "container."), args)
	// the host's unreferenced build cache (deploy-script.ts buildBuildCachePruneScript) and the running-container count (patch.service.ts)
	case "builder.prune":
		if err := only(args); err != nil {
			return "", err
		}
		return "docker builder prune -f 2>/dev/null || true", nil
	case "docker.running-count":
		if err := only(args); err != nil {
			return "", err
		}
		return "docker ps -q | wc -l", nil
	case "proxy.logs":
		if err := only(args, "tail"); err != nil {
			return "", err
		}
		n, err := intIn(args, "tail", 1, 1000)
		if err != nil {
			return "", err
		}
		return "docker logs --tail " + strconv.Itoa(n) + " tugra-proxy 2>&1", nil
	case "test.start", "test.status", "test.logs", "test.stop", "test.cleanup":
		return testRun(op, args)
	case "patch.check":
		// read-only, no arguments: the embedded script (see patch.go)
		if err := only(args); err != nil {
			return "", err
		}
		return patchCheckScript, nil
	case "host.journal-vacuum":
		return hostJournalVacuum(args)
	case "docker.disk-usage":
		// mirrors buildDiskUsageScript (apps/hub-api src/server-ops/cleanup-script.ts): read-only, no arguments
		if err := only(args); err != nil {
			return "", err
		}
		return "docker system df --format '{{json .}}'", nil
	}
	return "", fmt.Errorf("unknown op %q", op)
}

// containerNameRe mirrors CONTAINER_RE (apps/hub-api src/server-ops/container-ops.service.ts).
var containerNameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)

// containerAction mirrors containerActionScript (the same file): one lifecycle action on one container of the host. The hub lets nobody touch
// Tugra's own stack (tugra-hub-api-1, tugra-proxy, ...) or remove a managed app's or database's container this way; the agent holds to the
// same two rules itself, so they do not depend on the hub.
func containerAction(action string, args map[string]string) (string, error) {
	if err := only(args, "name"); err != nil {
		return "", err
	}
	name := args["name"]
	if !containerNameRe.MatchString(name) {
		return "", fmt.Errorf("argument \"name\" is not a container name")
	}
	lower := strings.ToLower(name)
	if strings.HasPrefix(lower, "tugra-") {
		return "", fmt.Errorf("%s is part of Tugra's own stack", name)
	}
	if action == "remove" {
		if strings.HasPrefix(lower, "tugra_") {
			return "", fmt.Errorf("%s belongs to an app or a database: delete that instead", name)
		}
		return "docker rm -f " + name, nil
	}
	return "docker " + action + " " + name, nil
}

// only accepts exactly the named keys.
func only(args map[string]string, keys ...string) error {
	allowed := map[string]bool{}
	for _, k := range keys {
		allowed[k] = true
	}
	var extra []string
	for k := range args {
		if !allowed[k] {
			extra = append(extra, k)
		}
	}
	sort.Strings(extra)
	if len(extra) > 0 {
		return fmt.Errorf("unknown argument(s): %v", extra)
	}
	for _, k := range keys {
		if _, ok := args[k]; !ok {
			return fmt.Errorf("missing argument %q", k)
		}
	}
	return nil
}

// intIn parses a whole number in [lo, hi] written in its canonical form (no sign, no leading zero, no spaces).
func intIn(args map[string]string, key string, lo, hi int) (int, error) {
	v := args[key]
	n, err := strconv.Atoi(v)
	if err != nil || strconv.Itoa(n) != v || n < lo || n > hi {
		return 0, fmt.Errorf("argument %q must be a whole number from %d to %d", key, lo, hi)
	}
	return n, nil
}

// retagRunningImages mirrors RETAG_RUNNING_IMAGES (apps/hub-api src/server-ops/cleanup-script.ts).
const retagRunningImages = "for c in $(docker ps -aq --filter name=tugra_); do ref=$(docker inspect -f '{{.Config.Image}}' \"$c\" 2>/dev/null) || continue; " +
	"case \"$ref\" in tugra_*:*) ;; *) continue;; esac; docker image inspect \"$ref\" >/dev/null 2>&1 && continue; " +
	"id=$(docker inspect -f '{{.Image}}' \"$c\") && docker tag \"$id\" \"$ref\" && echo \"TUGRA_RETAGGED $ref\"; done; true"

// cleanupPrune mirrors buildCleanupScript (apps/hub-api src/server-ops/cleanup-script.ts): the scoped, rollback-safe host cleanup.
func cleanupPrune(args map[string]string) (string, error) {
	if err := only(args, "volumes", "retentionHours", "cacheKeepGb"); err != nil {
		return "", err
	}
	if v := args["volumes"]; v != "true" && v != "false" {
		return "", fmt.Errorf(`argument "volumes" must be "true" or "false"`)
	}
	hours, err := intIn(args, "retentionHours", 1, 24*365)
	if err != nil {
		return "", err
	}
	keepGb, err := intIn(args, "cacheKeepGb", 1, 500)
	if err != nil {
		return "", err
	}
	steps := []string{
		retagRunningImages,
		"docker image prune -f",
		"docker builder prune -af --filter until=" + strconv.Itoa(hours) + "h",
		"docker builder prune -af --keep-storage " + strconv.Itoa(keepGb) + "GB",
	}
	if args["volumes"] == "true" {
		steps = append(steps, "docker volume prune -f --filter label=com.docker.volume.anonymous")
	}
	out := "rc=0; "
	for _, s := range steps {
		out += s + " || rc=1; "
	}
	return out + "exit $rc", nil
}

// shq mirrors the hub's shq: a single-quoted shell word.
func shq(v string) string { return "'" + strings.ReplaceAll(v, "'", `'\''`) + "'" }

var (
	appIDRe      = regexp.MustCompile(`^[a-z0-9]{1,64}$`)
	customRepoRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._/:-]*$`)
)

func splitList(v string) []string {
	if v == "" {
		return nil
	}
	return strings.Split(v, ",")
}

// imagesRemove mirrors buildImageRemoveScriptForTags (apps/hub-api src/deploy/deploy-script.ts): remove an app's image tags, only those
// in its own `tugra_<id>:` namespace (or `/tugra_<id>:` under a registry), or a custom-named tag whose version is one of the app's own
// deployments; a tag any container still uses is kept and reported (rc=1).
func imagesRemove(args map[string]string) (string, error) {
	if err := only(args, "appId", "tags", "owned"); err != nil {
		return "", err
	}
	appID := args["appId"]
	if !appIDRe.MatchString(appID) {
		return "", fmt.Errorf(`argument "appId" must be an app id`)
	}
	seg := "tugra_" + appID + ":"
	owned := map[string]bool{}
	for _, v := range splitList(args["owned"]) {
		owned[v] = true
	}
	ownedCustom := func(t string) bool {
		if len(owned) == 0 {
			return false
		}
		i := strings.LastIndex(t, ":")
		if i < 0 || i < strings.LastIndex(t, "/") {
			return false
		}
		return owned[t[i+1:]] && customRepoRe.MatchString(t[:i])
	}
	var uniq []string
	seen := map[string]bool{}
	for _, t := range splitList(args["tags"]) {
		if t == "" || seen[t] || !(strings.HasPrefix(t, seg) || strings.Contains(t, "/"+seg) || ownedCustom(t)) {
			continue
		}
		seen[t] = true
		uniq = append(uniq, t)
	}
	if len(uniq) == 0 {
		return "exit 0", nil
	}
	lines := make([]string, 0, len(uniq))
	for _, t := range uniq {
		lines = append(lines, `if [ -n "$(docker ps -aq --filter ancestor=`+shq(t)+` 2>/dev/null)" ]; then rc=1; `+
			`elif ! out=$(docker rmi `+shq(t)+` 2>&1); then printf %s "$out" | grep -qi 'no such image' || rc=1; fi`)
	}
	return "rc=0\n" + strings.Join(lines, "\n") + "\nexit $rc", nil
}
