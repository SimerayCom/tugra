package opcatalog

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The hub's builder made these scripts (packages/shared/fixtures/op-cleanup-prune.json): the agent must build the very same bytes.
func TestCleanupPruneMatchesTheHubBuilder(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "fixtures", "op-cleanup-prune.json"))
	if err != nil {
		t.Fatalf("read golden cases: %v", err)
	}
	var gold struct {
		Op    string `json:"op"`
		Cases []struct {
			Args   map[string]string `json:"args"`
			Script string            `json:"script"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &gold); err != nil {
		t.Fatal(err)
	}
	if gold.Op != "cleanup.prune" || len(gold.Cases) == 0 {
		t.Fatalf("unexpected golden file: %+v", gold)
	}
	for _, c := range gold.Cases {
		a, _ := json.Marshal(c.Args)
		got, err := Build(gold.Op, string(a))
		if err != nil {
			t.Fatalf("%v: %v", c.Args, err)
		}
		if got != c.Script {
			t.Fatalf("%v:\nagent %q\nhub   %q", c.Args, got, c.Script)
		}
	}
}

func TestCleanupPruneRefusesAnythingOutsideItsRule(t *testing.T) {
	bad := []string{
		`{"volumes":"false","retentionHours":"168"}`,                              // missing
		`{"volumes":"false","retentionHours":"168","cacheKeepGb":"10","x":"1"}`,   // unknown
		`{"volumes":"yes","retentionHours":"168","cacheKeepGb":"10"}`,             // not a boolean word
		`{"volumes":"false","retentionHours":"0","cacheKeepGb":"10"}`,             // below range
		`{"volumes":"false","retentionHours":"9000","cacheKeepGb":"10"}`,          // above range
		`{"volumes":"false","retentionHours":"168; rm -rf /","cacheKeepGb":"10"}`, // not a number
		`{"volumes":"false","retentionHours":"0168","cacheKeepGb":"10"}`,          // not canonical
		`{"volumes":"false","retentionHours":"168","cacheKeepGb":"501"}`,          // above range
		`{"volumes":false,"retentionHours":"168","cacheKeepGb":"10"}`,             // not a string
		`[]`,
	}
	for _, b := range bad {
		if s, err := Build("cleanup.prune", b); err == nil {
			t.Fatalf("accepted %s -> %q", b, s)
		}
	}
	if _, err := Build("shell.run", `{}`); err == nil || !strings.Contains(err.Error(), "unknown op") {
		t.Fatalf("an unknown op must be refused, got %v", err)
	}
}

func TestImagesRemoveMatchesTheHubBuilder(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "fixtures", "op-images-remove.json"))
	if err != nil {
		t.Fatalf("read golden cases: %v", err)
	}
	var gold struct {
		Op    string `json:"op"`
		Cases []struct {
			Args   map[string]string `json:"args"`
			Script string            `json:"script"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &gold); err != nil {
		t.Fatal(err)
	}
	for _, c := range gold.Cases {
		a, _ := json.Marshal(c.Args)
		got, err := Build(gold.Op, string(a))
		if err != nil {
			t.Fatalf("%v: %v", c.Args, err)
		}
		if got != c.Script {
			t.Fatalf("%v:\nagent %q\nhub   %q", c.Args, got, c.Script)
		}
	}
	if _, err := Build("images.remove", `{"appId":"../x","tags":"","owned":""}`); err == nil {
		t.Fatal("an app id outside its shape must be refused")
	}
}

func TestDiskUsageMatchesTheHubBuilderAndTakesNoArguments(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "fixtures", "op-docker-disk-usage.json"))
	if err != nil {
		t.Fatal(err)
	}
	var gold struct {
		Op    string `json:"op"`
		Cases []struct {
			Script string `json:"script"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &gold); err != nil {
		t.Fatal(err)
	}
	got, err := Build(gold.Op, `{}`)
	if err != nil || got != gold.Cases[0].Script {
		t.Fatalf("agent %q (%v), hub %q", got, err, gold.Cases[0].Script)
	}
	if _, err := Build(gold.Op, `{"x":"1"}`); err == nil {
		t.Fatal("an argument it does not take must be refused")
	}
}

func TestHostJournalVacuumMatchesTheHubWrapper(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "fixtures", "op-host-journal-vacuum.json"))
	if err != nil {
		t.Fatal(err)
	}
	var gold struct {
		Op    string `json:"op"`
		Cases []struct {
			Args   map[string]string `json:"args"`
			Script string            `json:"script"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &gold); err != nil {
		t.Fatal(err)
	}
	for _, c := range gold.Cases {
		a, _ := json.Marshal(c.Args)
		got, err := Build(gold.Op, string(a))
		if err != nil || got != c.Script {
			t.Fatalf("%v (%v):\nagent %q\nhub   %q", c.Args, err, got, c.Script)
		}
	}
	for _, bad := range []string{`{"keepMb":"49"}`, `{"keepMb":"20001"}`, `{"keepMb":"500","x":"1"}`, `{"keepMb":"5e2"}`} {
		if _, err := Build("host.journal-vacuum", bad); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
}

func TestPatchCheckIsTheEmbeddedHubScriptAndTakesNoArguments(t *testing.T) {
	got, err := Build("patch.check", `{}`)
	if err != nil || got == "" || !strings.Contains(got, "nsenter") && !strings.Contains(got, "--pid=host") {
		t.Fatalf("patch.check: %v %q", err, got)
	}
	if _, err := Build("patch.check", `{"x":"1"}`); err == nil {
		t.Fatal("an argument it does not take must be refused")
	}
}

func TestPatchApplyMatchesTheHubBuildersForEveryGoldenCase(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "fixtures", "op-patch-apply.json"))
	if err != nil {
		t.Fatal(err)
	}
	var gold struct {
		Op    string `json:"op"`
		Cases []struct {
			Args   map[string]string `json:"args"`
			Script string            `json:"script"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &gold); err != nil {
		t.Fatal(err)
	}
	if gold.Op != "patch.apply" || len(gold.Cases) < 6 {
		t.Fatalf("golden file: %q, %d cases", gold.Op, len(gold.Cases))
	}
	for _, c := range gold.Cases {
		a, _ := json.Marshal(c.Args)
		got, err := Build(gold.Op, string(a))
		if err != nil || got != c.Script {
			t.Fatalf("%v (%v): the agent's script differs from the hub's (%d vs %d bytes)", c.Args, err, len(got), len(c.Script))
		}
	}
}

func TestPatchApplyRefusesWhatTheHubNeverSends(t *testing.T) {
	ok := map[string]string{"kind": "one", "pkg": "openssl", "id": "deadbeef", "unitSec": "900", "lines": "0", "remainSec": "950", "killSec": "10"}
	with := func(k, v string) string {
		m := map[string]string{}
		for kk, vv := range ok {
			m[kk] = vv
		}
		if v == "<drop>" {
			delete(m, k)
		} else {
			m[k] = v
		}
		b, _ := json.Marshal(m)
		return string(b)
	}
	if _, err := Build("patch.apply", with("lines", "0")); err != nil {
		t.Fatalf("a valid request was refused: %v", err)
	}
	for _, bad := range []string{
		with("pkg", "openssl; reboot"), with("pkg", "-y"), with("pkg", "a'b"), with("pkg", "<drop>"),
		with("kind", "everything"), with("id", "DEADBEEF"), with("id", "dead"), with("id", "deadbeef'"),
		with("unitSec", "0"), with("unitSec", "1e3"), with("lines", "-1"), with("remainSec", "90001"), with("killSec", "301"),
		with("extra", "1"),
	} {
		if _, err := Build("patch.apply", bad); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
	all, _ := json.Marshal(map[string]string{"kind": "all", "pkg": "openssl", "id": "deadbeef", "unitSec": "900", "lines": "0", "remainSec": "950", "killSec": "10"})
	if _, err := Build("patch.apply", string(all)); err == nil {
		t.Fatal("a package with kind all must be refused")
	}
}

func TestTemplateVersionsAreTheHashesOfWhatTheAgentCarries(t *testing.T) {
	v := TemplateVersions()
	sum := func(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:])[:12] }
	if v["patch.apply"] != sum(patchApplyJSON) || v["patch.check"] != sum([]byte(patchCheckScript)) {
		t.Fatalf("versions %v", v)
	}
	for op, h := range v {
		if len("opv:"+op+":"+h) > 64 || len(h) != 12 {
			t.Fatalf("feature for %s too long or malformed: %q", op, h)
		}
	}
}

func TestProxyOpsMatchTheHubBuilders(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "fixtures", "op-proxy.json"))
	if err != nil {
		t.Fatal(err)
	}
	var gold struct {
		Cases []struct {
			Op     string            `json:"op"`
			Args   map[string]string `json:"args"`
			Script string            `json:"script"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &gold); err != nil {
		t.Fatal(err)
	}
	for _, c := range gold.Cases {
		a, _ := json.Marshal(c.Args)
		got, err := Build(c.Op, string(a))
		if err != nil || got != c.Script {
			t.Fatalf("%s %v (%v): agent %q, hub %q", c.Op, c.Args, err, got, c.Script)
		}
	}
	for _, bad := range [][2]string{{"proxy.logs", `{"tail":"0"}`}, {"proxy.logs", `{"tail":"1001"}`}, {"proxy.logs", `{"tail":"5; reboot"}`}, {"proxy.stop", `{"name":"x"}`}} {
		if _, err := Build(bad[0], bad[1]); err == nil {
			t.Fatalf("accepted %s %s", bad[0], bad[1])
		}
	}
}

func TestAppLifecycleOpsMatchTheHubBuilders(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "fixtures", "op-app-lifecycle.json"))
	if err != nil {
		t.Fatal(err)
	}
	var gold struct {
		Cases []struct {
			Op     string            `json:"op"`
			Args   map[string]string `json:"args"`
			Script string            `json:"script"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &gold); err != nil {
		t.Fatal(err)
	}
	for _, c := range gold.Cases {
		a, _ := json.Marshal(c.Args)
		got, err := Build(c.Op, string(a))
		if err != nil || got != c.Script {
			t.Fatalf("%s %v (%v): agent %q, hub %q", c.Op, c.Args, err, got, c.Script)
		}
	}
	for _, bad := range []string{`{"app":"a1; reboot"}`, `{"app":"A1"}`, `{"app":""}`, `{"app":"a1","x":"1"}`} {
		if _, err := Build("app.restart", bad); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
}

func TestMiscOpsMatchTheHubBuilders(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "fixtures", "op-misc.json"))
	if err != nil {
		t.Fatal(err)
	}
	var gold struct {
		Cases []struct {
			Op     string            `json:"op"`
			Args   map[string]string `json:"args"`
			Script string            `json:"script"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &gold); err != nil {
		t.Fatal(err)
	}
	for _, c := range gold.Cases {
		a, _ := json.Marshal(c.Args)
		got, err := Build(c.Op, string(a))
		if err != nil || got != c.Script {
			t.Fatalf("%s (%v): agent %q, hub %q", c.Op, err, got, c.Script)
		}
		if _, err := Build(c.Op, `{"x":"1"}`); err == nil {
			t.Fatalf("%s accepted an argument it does not take", c.Op)
		}
	}
}

func TestFixedOpsAreCarriedAndVersioned(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("scripts", "fixed.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]string
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	v := TemplateVersions()
	for _, op := range FixedOps {
		got, err := Build(op, `{}`)
		if err != nil || got == "" || got != m[op] {
			t.Fatalf("%s: %v", op, err)
		}
		if _, err := Build(op, `{"x":"1"}`); err == nil {
			t.Fatalf("%s accepted an argument", op)
		}
		s := sha256.Sum256([]byte(m[op]))
		if v[op] != hex.EncodeToString(s[:])[:12] {
			t.Fatalf("%s version %q", op, v[op])
		}
	}
	if len(m) != len(FixedOps) {
		t.Fatalf("fixed.json holds %d scripts, the catalog names %d", len(m), len(FixedOps))
	}
}

func TestContainerOpsMatchTheHubAndKeepTugrasOwnContainersOut(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "fixtures", "op-container.json"))
	if err != nil {
		t.Fatal(err)
	}
	var gold struct {
		Cases []struct {
			Op     string            `json:"op"`
			Args   map[string]string `json:"args"`
			Script string            `json:"script"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &gold); err != nil || len(gold.Cases) == 0 {
		t.Fatalf("fixture: %v (%d cases)", err, len(gold.Cases))
	}
	for _, c := range gold.Cases {
		a, _ := json.Marshal(c.Args)
		got, err := Build(c.Op, string(a))
		if err != nil || got != c.Script {
			t.Fatalf("%s %v (%v): agent %q, hub %q", c.Op, c.Args, err, got, c.Script)
		}
	}
	for _, op := range []string{"container.start", "container.stop", "container.restart", "container.remove"} {
		for _, bad := range []string{`{}`, `{"name":""}`, `{"name":"a b"}`, `{"name":"a;reboot"}`, `{"name":"-f"}`, `{"name":"$(id)"}`, `{"name":"a\nb"}`, `{"name":"nginx","x":"1"}`,
			`{"name":"tugra-hub-api-1"}`, `{"name":"tugra-updater"}`, `{"name":"Tugra-Proxy"}`, `{"name":"tugra-agent"}`} {
			if s, err := Build(op, bad); err == nil {
				t.Fatalf("%s accepted %s: %q", op, bad, s)
			}
		}
	}
	for _, managed := range []string{`{"name":"tugra_db_a1"}`, `{"name":"tugra_cmx8tf4qm000jnr1acbubj2g2"}`} {
		if s, err := Build("container.remove", managed); err == nil {
			t.Fatalf("container.remove accepted a managed container %s: %q", managed, s)
		}
	}
	if _, err := Build("container.exec", `{"name":"nginx"}`); err == nil {
		t.Fatal("an operation outside the catalog was accepted")
	}
}
