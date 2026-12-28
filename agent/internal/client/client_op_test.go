package client

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/journal"
	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

// op sends a protocol v3 "op" frame signed with `signedArgs` (so a test can send arguments that differ from what was signed).
func (h *fakeHub) op(hc *hubConn, reqID, op, args, signedArgs string) {
	hc.send(map[string]any{"type": "op", "reqId": reqID, "op": op, "args": args, "timeoutMs": 5000, "capability": "deploy",
		"sig": h.sign(protocol.CanonicalOp(reqID, op, signedArgs, 5000, "deploy"))})
}

func TestAgentAdvertisesTheOpCatalog(t *testing.T) {
	h := newFakeHub(t)
	stop := startAgent(t, h, journal.New(""))
	defer stop()
	_ = h.nextConn()
	fs := strings.Join(<-h.feats, ",")
	if !strings.Contains(fs, protocol.FeatureOpCatalog) || !strings.Contains(fs, "op:cleanup.prune") {
		t.Fatalf("auth must advertise the op catalog and its operations, got %v", fs)
	}
}

func TestAnOpOutsideTheCatalogOrItsRuleIsRefusedBeforeAnythingRuns(t *testing.T) {
	h := newFakeHub(t)
	stop := startAgent(t, h, journal.New(""))
	defer stop()
	hc := h.nextConn()
	h.op(hc, "op-unknown", "shell.run", `{}`, `{}`)
	if m := hc.waitFor(t, "command_result", "op-unknown", 0, 10*time.Second); m["exitCode"].(float64) != 126 || !strings.Contains(m["output"].(string), "TUGRA_OP_REFUSED unknown op") {
		t.Fatalf("unknown op: %v", m)
	}
	h.op(hc, "op-badargs", "cleanup.prune", `{"volumes":"false","retentionHours":"168; reboot","cacheKeepGb":"10"}`, `{"volumes":"false","retentionHours":"168; reboot","cacheKeepGb":"10"}`)
	if m := hc.waitFor(t, "command_result", "op-badargs", 0, 10*time.Second); m["exitCode"].(float64) != 126 {
		t.Fatalf("arguments outside the rule: %v", m)
	}
}

func TestAnOpWhoseArgumentsWereNotWhatTheHubSignedNeverRuns(t *testing.T) {
	h := newFakeHub(t)
	stop := startAgent(t, h, journal.New(""))
	defer stop()
	hc := h.nextConn()
	// arguments swapped after signing: rejected on the signature, nothing answered, nothing run
	h.op(hc, "op-forged", "cleanup.prune", `{"cacheKeepGb":"1","retentionHours":"1","volumes":"true"}`, `{"cacheKeepGb":"10","retentionHours":"168","volumes":"false"}`)
	// a malformed name never reaches the catalog either
	h.op(hc, "op-name", "Cleanup;prune", `{}`, `{}`)
	time.Sleep(500 * time.Millisecond)
	if hc.count("command_result", "op-forged") != 0 || hc.count("command_result", "op-name") != 0 {
		t.Fatal("a forged or malformed op must get no result at all")
	}
}

// A test operation starts a container from an image the hub names: it runs only where "tests" was granted, whatever capability it is signed with.
func TestATestOpRunsOnlyUnderTheTestsCapability(t *testing.T) {
	h := newFakeHub(t)
	stop := startAgent(t, h, journal.New(""))
	defer stop()
	hc := h.nextConn()
	h.op(hc, "op-test-borrowed", "test.status", `{"attempt":"1","run":"r1"}`, `{"attempt":"1","run":"r1"}`)
	args := `{"attempt":"1","run":"r1"}`
	hc.send(map[string]any{"type": "op", "reqId": "op-test-ungranted", "op": "test.status", "args": args, "timeoutMs": 5000, "capability": "tests",
		"sig": h.sign(protocol.CanonicalOp("op-test-ungranted", "test.status", args, 5000, "tests"))})
	time.Sleep(500 * time.Millisecond)
	if hc.count("command_result", "op-test-borrowed") != 0 || hc.count("command_result", "op-test-ungranted") != 0 {
		t.Fatal("a test op ran without the tests capability")
	}
}

// Looking at an address for a monitor is a permission of its own: signed with another capability, or without the grant, it gets no answer.
func TestAProbeRunsOnlyWhereItWasGranted(t *testing.T) {
	h := newFakeHub(t)
	stop := startAgent(t, h, journal.New(""))
	defer stop()
	hc := h.nextConn()
	args := `{"insecure":"false","kind":"tcp","method":"","own":"","redirects":"0","target":"127.0.0.1:1","timeoutMs":"1000"}`
	h.op(hc, "op-probe-borrowed", "net.probe", args, args)
	hc.send(map[string]any{"type": "op", "reqId": "op-probe-ungranted", "op": "net.probe", "args": args, "timeoutMs": 5000, "capability": "probe",
		"sig": h.sign(protocol.CanonicalOp("op-probe-ungranted", "net.probe", args, 5000, "probe"))})
	time.Sleep(500 * time.Millisecond)
	if hc.count("command_result", "op-probe-borrowed") != 0 || hc.count("command_result", "op-probe-ungranted") != 0 {
		t.Fatal("a probe ran without its capability")
	}
}

// The server's owner chose catalog operations only for this capability: a script the hub signed is refused with a result, before it runs, and an operation still does.
func TestACatalogOnlyServerRefusesASignedScriptAndSaysSo(t *testing.T) {
	h := newFakeHub(t)
	stop := startAgentCatalogOnly(t, h, journal.New(""), "deploy")
	defer stop()
	hc := h.nextConn()
	if fs := strings.Join(<-h.feats, ","); !strings.Contains(fs, "catalog_only:deploy") {
		t.Fatalf("the hub must be told, got %v", fs)
	}
	marker := filepath.Join(t.TempDir(), "ran")
	for id, durable := range map[string]bool{"cmd-refused": false, "cmd-refused-durable": true} {
		h.command(hc, id, "touch "+marker, 5000, durable)
		if m := hc.waitFor(t, "command_result", id, 0, 10*time.Second); m["exitCode"].(float64) != 126 || m["output"].(string) != "TUGRA_CATALOG_ONLY deploy" {
			t.Fatalf("%s: %v", id, m)
		}
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("the refused script ran (%v)", err)
	}
	// an operation reaches the catalog: this one is refused for its arguments, by the catalog itself
	h.op(hc, "op-still-read", "cleanup.prune", `{}`, `{}`)
	if m := hc.waitFor(t, "command_result", "op-still-read", 0, 10*time.Second); !strings.HasPrefix(m["output"].(string), "TUGRA_OP_REFUSED") {
		t.Fatalf("operation: %v", m)
	}
}
