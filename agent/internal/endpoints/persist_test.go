package endpoints

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

const bootURL = "wss://boot.example.com/agent"

func list(urls ...string) []Endpoint {
	var out []Endpoint
	for _, u := range urls {
		out = append(out, Endpoint{URL: u})
	}
	return out
}

// A save that fails must not leave the published list changed without a switch decision: nothing is published, and when the
// hub resends the same list and the save works, Apply reports the change against the SAVED state.
func TestFailedSaveKeepsTheSavedListAndTheResendStillReportsTheChange(t *testing.T) {
	path := filepath.Join(t.TempDir(), "endpoints.json")
	m, err := Open(path, Endpoint{URL: bootURL}, false)
	if err != nil {
		t.Fatal(err)
	}
	fail := true
	m.writeFile = func(name string, b []byte, perm os.FileMode) error {
		if fail {
			return errors.New("disk full")
		}
		return os.WriteFile(name, b, perm)
	}
	changed, err := m.Apply(7, list("wss://a.example.com/agent"))
	if !errors.Is(err, ErrSaveFailed) || changed {
		t.Fatalf("a failed save: changed=%v err=%v, want ErrSaveFailed and no change", changed, err)
	}
	if got := m.Primary().URL; got != bootURL || m.Rev() != 0 {
		t.Fatalf("after a failed save the published list is %s rev %d, want the saved one (bootstrap, rev 0)", got, m.Rev())
	}
	fail = false
	changed, err = m.Apply(7, list("wss://a.example.com/agent")) // the hub's resend
	if err != nil || !changed || m.Primary().URL != "wss://a.example.com/agent" {
		t.Fatalf("the resend after a recovered disk: changed=%v err=%v primary=%s, want the change reported", changed, err, m.Primary().URL)
	}
}

// A hung write of the state file neither blocks readers nor pins the caller: Apply gives up after the persistence timeout, a
// second Apply is refused at once instead of piling up behind the stuck worker, and the published list stays the saved one.
func TestHungSaveDoesNotPinTheCallerOrReaders(t *testing.T) {
	path := filepath.Join(t.TempDir(), "endpoints.json")
	m, _ := Open(path, Endpoint{URL: bootURL}, false)
	m.persistTimeout = 150 * time.Millisecond
	entered, release := make(chan struct{}, 1), make(chan struct{})
	m.writeFile = func(name string, b []byte, perm os.FileMode) error {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
		return os.WriteFile(name, b, perm)
	}
	t0 := time.Now()
	done := make(chan error, 1)
	go func() { _, err := m.Apply(5, list("wss://a.example.com/agent")); done <- err }()
	<-entered
	read := make(chan []Endpoint, 1)
	go func() { read <- m.Order(); _ = m.Rev(); _ = m.Primary(); _ = m.AllowPlain(); _ = m.Bootstrap() }()
	select {
	case o := <-read:
		if len(o) != 1 || o[0].URL != bootURL {
			t.Fatalf("Order() during the stuck save = %v, want the saved list", o)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("readers are blocked behind a stalled state-file write")
	}
	if err := <-done; !errors.Is(err, ErrSaveFailed) || time.Since(t0) > 3*time.Second {
		t.Fatalf("Apply on a hung save: err=%v after %v, want ErrSaveFailed soon", err, time.Since(t0))
	}
	t1 := time.Now()
	if _, err := m.Apply(6, list("wss://b.example.com/agent")); !errors.Is(err, ErrSaveFailed) || time.Since(t1) > time.Second {
		t.Fatalf("a second Apply behind a stuck worker: err=%v after %v, want an immediate refusal", err, time.Since(t1))
	}
	close(release)
	deadline := time.Now().Add(2 * time.Second)
	for m.saving.Load() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	changed, err := m.Apply(6, list("wss://b.example.com/agent"))
	if err != nil || !changed || m.Primary().URL != "wss://b.example.com/agent" {
		t.Fatalf("after the disk answered again: changed=%v err=%v primary=%s", changed, err, m.Primary().URL)
	}
	re, _ := Open(path, Endpoint{URL: bootURL}, false)
	if re.Rev() != 6 {
		t.Fatalf("the file holds rev %d, want 6", re.Rev())
	}
}
