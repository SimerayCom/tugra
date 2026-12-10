package drains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

func newTestStore(t *testing.T, opts *protocol.DrainOptions) (*fileSender, string) {
	t.Helper()
	root := t.TempDir()
	old := storeRoot
	storeRoot = root
	t.Cleanup(func() { storeRoot = old })
	s, err := newSender(protocol.DrainCfg{ID: "tugra-local-store", Type: "file", Scope: "app", Options: opts}, "srv")
	if err != nil {
		t.Fatal(err)
	}
	return s.(*fileSender), root
}

func TestStoreDirOf(t *testing.T) {
	cases := map[string]string{
		"tugra_abc":                         "tugra_abc",
		"/tugra_abc__rollout":               "tugra_abc",
		"tugra_abc__prev":                   "tugra_abc",
		"tugra_abc-web-1":                   "tugra_abc-web-1",
		"tugra-agent":                       "",
		"coolify-proxy":                     "",
		"tugra_../../etc":                   "",
		"tugra_" + strings.Repeat("a", 200): "",
	}
	for in, want := range cases {
		if got := storeDirOf(in); got != want {
			t.Errorf("storeDirOf(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestFileSenderAppendsPerAppAndDay(t *testing.T) {
	s, root := newTestStore(t, nil)
	d1 := time.Date(2026, 12, 2, 23, 59, 59, 0, time.UTC)
	d2 := d1.Add(2 * time.Second)
	// the store's clock is the test's: the sweep after the write judges age against it, never against the wall clock
	// (with time.Now the day-1 file fell out of the 7-day retention on 10 Dec 2026 and was swept before it was read)
	s.now = func() time.Time { return d2.Add(time.Minute) }
	lines := []LogLine{
		{Container: "tugra_app1", Message: "hello\n", TS: d1, Stream: "stdout"},
		{Container: "tugra_app1__rollout", Message: "multi\nline", TS: d2, Stream: "stderr"},
		{Container: "tugra-proxy", Message: "not stored", TS: d1},
	}
	if err := s.Send(context.Background(), lines); err != nil {
		t.Fatal(err)
	}
	b1, _ := os.ReadFile(filepath.Join(root, "tugra_app1", "2026-12-02.log"))
	b2, _ := os.ReadFile(filepath.Join(root, "tugra_app1", "2026-12-03.log"))
	if string(b1) != "2026-12-02T23:59:59Z stdout hello\n" {
		t.Fatalf("day 1: %q", b1)
	}
	if string(b2) != "2026-12-03T00:00:01Z stderr multi\\nline\n" {
		t.Fatalf("day 2: %q", b2)
	}
	if _, err := os.Stat(filepath.Join(root, "tugra-proxy")); !os.IsNotExist(err) {
		t.Fatal("a non-app container was stored")
	}
}

func TestFileSenderSweepsOldAndOversized(t *testing.T) {
	days, maxMB := 7, 10
	s, root := newTestStore(t, &protocol.DrainOptions{RetainDays: &days, MaxMB: &maxMB})
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	s.now = func() time.Time { return now }
	dir := filepath.Join(root, "tugra_app1")
	os.MkdirAll(dir, 0o750)
	write := func(name string, size int) {
		os.WriteFile(filepath.Join(dir, name), make([]byte, size), 0o640)
	}
	write("2026-12-01.log", 10)    // older than 7 days: removed
	write("2026-12-05.log", 6<<20) // oldest within retention: removed for size
	write("2026-12-08.log", 6<<20) // kept once under the cap
	write("2026-12-10.log", 1<<20) // today: always kept
	write("notes.txt", 1)          // not a day file: untouched
	s.sweep()
	for name, want := range map[string]bool{"2026-12-01.log": false, "2026-12-05.log": false, "2026-12-08.log": true, "2026-12-10.log": true, "notes.txt": true} {
		_, err := os.Stat(filepath.Join(dir, name))
		if got := err == nil; got != want {
			t.Errorf("%s present=%v, want %v", name, got, want)
		}
	}
}

func TestFileSenderRefusesBadLimits(t *testing.T) {
	zero := 0
	if _, err := newSender(protocol.DrainCfg{ID: "x", Type: "file", Options: &protocol.DrainOptions{RetainDays: &zero}}, "srv"); err == nil {
		t.Fatal("0 retention days accepted")
	}
}
