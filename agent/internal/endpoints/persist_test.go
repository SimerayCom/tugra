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

// A hung write of the state file neither blocks readers nor pins the caller: Apply gives up waiting after the persistence
// timeout and says PENDING — not rejected — while the worker, which owns commit AND publication, keeps going. A second Apply
// is refused at once. When the write finally lands, the file and the published list change together, and the outcome
// arrives on Pending(); a reopen between that late commit and any retry already sees the committed revision, and an older
// revision can no longer overwrite it.
func TestHungSaveIsPendingAndALateCommitPublishesWithTheFile(t *testing.T) {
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
	if err := <-done; !errors.Is(err, ErrSavePending) || errors.Is(err, ErrSaveFailed) || time.Since(t0) > 3*time.Second {
		t.Fatalf("Apply on a hung save: err=%v after %v, want ErrSavePending (not a rejection) soon", err, time.Since(t0))
	}
	pending := m.Pending()
	if pending == nil {
		t.Fatal("no outcome channel for the save Apply stopped waiting for")
	}
	t1 := time.Now()
	if _, err := m.Apply(6, list("wss://b.example.com/agent")); !errors.Is(err, ErrSaveBusy) || time.Since(t1) > time.Second {
		t.Fatalf("a second Apply behind a stuck worker: err=%v after %v, want an immediate ErrSaveBusy", err, time.Since(t1))
	}
	if _, err := m.Apply(4, list("wss://old.example.com/agent")); !errors.Is(err, ErrStaleRev) {
		t.Fatalf("an older revision while rev 5 is being committed: err=%v, want ErrStaleRev (it must not overwrite the newer commit)", err)
	}

	close(release) // the late commit
	var res SaveResult
	select {
	case res = <-pending:
	case <-time.After(3 * time.Second):
		t.Fatal("the worker's outcome never arrived")
	}
	if res.Err != nil || !res.Changed {
		t.Fatalf("the late commit's outcome = %+v, want committed and changed", res)
	}
	// Between the late commit and any retry: the file and the live list agree on rev 5.
	re, _ := Open(path, Endpoint{URL: bootURL}, false)
	if re.Rev() != 5 || re.Primary().URL != "wss://a.example.com/agent" {
		t.Fatalf("a reopen right after the late commit sees rev %d primary %s, want rev 5 and the new list", re.Rev(), re.Primary().URL)
	}
	if m.Rev() != 5 || m.Primary().URL != "wss://a.example.com/agent" {
		t.Fatalf("the live list after the late commit is rev %d primary %s, want it published with the file", m.Rev(), m.Primary().URL)
	}
	// The retry of the same revision is idempotent and reports no change (the switch decision was taken on Pending()).
	deadline := time.Now().Add(2 * time.Second)
	for m.saving.Load() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if changed, err := m.Apply(5, list("wss://a.example.com/agent")); err != nil || changed {
		t.Fatalf("retry of the committed revision: changed=%v err=%v, want idempotent", changed, err)
	}
	if _, err := m.Apply(4, list("wss://old.example.com/agent")); !errors.Is(err, ErrStaleRev) {
		t.Fatalf("older revision after the commit: err=%v, want ErrStaleRev", err)
	}
	if changed, err := m.Apply(6, list("wss://b.example.com/agent")); err != nil || !changed {
		t.Fatalf("a newer revision after the disk answered: changed=%v err=%v", changed, err)
	}
}

// An Apply that has returned its outcome leaves nothing running: the next Apply is never refused as busy by a worker that already
// finished. (The worker used to clear its "saving" flag after sending the outcome, so a caller that went straight on could meet it.)
func TestAnApplyThatReturnedIsNeverFollowedByBusy(t *testing.T) {
	path := filepath.Join(t.TempDir(), "endpoints.json")
	m, err := Open(path, Endpoint{URL: bootURL}, false)
	if err != nil {
		t.Fatal(err)
	}
	m.writeFile = func(name string, b []byte, perm os.FileMode) error { return os.WriteFile(name, b, perm) }
	for rev := int64(1); rev <= 3000; rev++ {
		url := "wss://a.example.com/agent"
		if rev%2 == 0 {
			url = "wss://b.example.com/agent"
		}
		if _, err := m.Apply(rev, list(url)); err != nil {
			t.Fatalf("Apply(rev %d) right after the previous one returned: %v (a finished save must not read as busy)", rev, err)
		}
	}
	if !m.Quiesce(2 * time.Second) {
		t.Fatal("the worker is still saving after the last Apply returned")
	}
}
