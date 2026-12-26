package opcatalog

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

type templateCase struct {
	Op      string            `json:"op"`
	Args    map[string]string `json:"args"`
	Script  string            `json:"script"`
	Version string            `json:"version"`
}

func templateCases(t *testing.T) []templateCase {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "fixtures", "op-templates.json"))
	if err != nil {
		t.Fatal(err)
	}
	var gold struct {
		Cases []templateCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &gold); err != nil || len(gold.Cases) == 0 {
		t.Fatalf("fixture: %v (%d cases)", err, len(gold.Cases))
	}
	return gold.Cases
}

func TestTemplateOpsMatchTheHubBuildersAndItsVersions(t *testing.T) {
	versions := TemplateVersions()
	seen := map[string]bool{}
	for _, c := range templateCases(t) {
		seen[c.Op] = true
		a, _ := json.Marshal(c.Args)
		got, err := Build(c.Op, string(a))
		if err != nil || got != c.Script {
			t.Fatalf("%s %v (%v):\nagent %q\nhub   %q", c.Op, c.Args, err, got, c.Script)
		}
		if versions[c.Op] != c.Version {
			t.Fatalf("%s: version %q, the hub computes %q", c.Op, versions[c.Op], c.Version)
		}
	}
	for _, op := range TemplateOps {
		tpl, ok := template(op)
		if !ok || !seen[op] || !slices.Contains(Ops, op) {
			t.Fatalf("%s: carried %v, golden case %v, advertised %v", op, ok, seen[op], slices.Contains(Ops, op))
		}
		if RequiredCapability(op) != tpl.Capability {
			t.Fatalf("%s runs under %q, its template says %q", op, RequiredCapability(op), tpl.Capability)
		}
	}
	if len(templates) != len(TemplateOps) {
		t.Fatalf("templates.json holds %d operations, the catalog names %d", len(templates), len(TemplateOps))
	}
	for _, op := range FixedOps {
		if !slices.Contains(Ops, op) {
			t.Fatalf("%s is carried but not advertised", op)
		}
	}
}

func TestTemplateOpsRefuseWhatIsOutsideTheirRules(t *testing.T) {
	bad := []string{"", "a b", "a'b", `a"b`, "$(id)", "a;b", "a\nb", "a\n", "-f", "@@name@@", "`id`", `a\`, "../x"}
	for _, c := range templateCases(t) {
		try := func(args map[string]string) {
			a, _ := json.Marshal(args)
			if s, err := Build(c.Op, string(a)); err == nil {
				t.Fatalf("%s accepted %v: %q", c.Op, args, s)
			}
		}
		with := func(key, value string) map[string]string {
			m := map[string]string{key: value}
			for k, v := range c.Args {
				if k != key {
					m[k] = v
				}
			}
			return m
		}
		for key := range c.Args {
			for _, v := range bad {
				try(with(key, v))
			}
		}
		try(with("x", "1"))
		try(map[string]string{})
	}
	for _, name := range []string{"tugra-swarm-proxy", "postgres", "tugra_", "tugra_A1", "tugra_a-b"} {
		a, _ := json.Marshal(map[string]string{"name": name})
		if s, err := Build("service.remove", string(a)); err == nil {
			t.Fatalf("service.remove accepted %s: %q", name, s)
		}
	}
	for _, n := range []string{"-1", "+1", "01", "1.5", "10001"} {
		a, _ := json.Marshal(map[string]string{"name": "tugra_a1", "replicas": n, "polls": "10"})
		if s, err := Build("service.scale", string(a)); err == nil {
			t.Fatalf("service.scale accepted %s replicas: %q", n, s)
		}
	}
}

func TestATemplateThatIsNotCompleteIsNotCarried(t *testing.T) {
	for name, raw := range map[string]string{
		"no script":            `{"a.b":{"capability":"bulk","args":{}}}`,
		"no capability":        `{"a.b":{"args":{},"script":"true"}}`,
		"argument not placed":  `{"a.b":{"capability":"bulk","args":{"n":{"match":"^a$"}},"script":"true"}}`,
		"rule open at one end": `{"a.b":{"capability":"bulk","args":{"n":{"match":"^a"}},"script":"echo @@n@@"}}`,
		"rule not a pattern":   `{"a.b":{"capability":"bulk","args":{"n":{"match":"^($"}},"script":"echo @@n@@"}}`,
		"null":                 `{"a.b":null}`,
		"not JSON":             `{`,
	} {
		if got := parseTemplates([]byte(raw)); len(got) != 0 {
			t.Fatalf("%s: carried %v", name, got)
		}
	}
}

func TestEveryCleanupOperationIsCarried(t *testing.T) {
	if strings.Join(CatalogOnlyCapabilities, ",") != "cleanup" {
		t.Fatalf("a capability joins the list only when every one of its scripts has an operation: %v", CatalogOnlyCapabilities)
	}
	for _, op := range []string{"cleanup.prune", "cleanup.preview", "cleanup.preview-volumes", "cleanup.journal-usage", "cleanup.logs-usage", "docker.disk-usage", "host.journal-vacuum", "images.remove"} {
		if !slices.Contains(Ops, op) {
			t.Fatalf("%s is not in the catalog", op)
		}
	}
}
