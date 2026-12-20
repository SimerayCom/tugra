package opcatalog

import (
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
