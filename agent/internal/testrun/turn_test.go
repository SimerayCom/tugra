package testrun

import (
	"errors"
	"testing"
	"time"
)

func TestACleanupWaitsForTheStartOfItsAttemptAndNoStartFollowsIt(t *testing.T) {
	a := turns{byID: map[string]*turn{}}
	started, err := a.enter("r1-1", false, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	cleaned := make(chan func(), 1)
	go func() {
		leave, _ := a.enter("r1-1", true, time.Now())
		cleaned <- leave
	}()
	select {
	case <-cleaned:
		t.Fatal("the cleanup did not wait for the start that is at work")
	case <-time.After(50 * time.Millisecond):
	}
	if other, err := a.enter("r1-2", false, time.Now()); err != nil {
		t.Fatal("another attempt does not wait")
	} else {
		other()
	}
	started()
	(<-cleaned)()
	if _, err := a.enter("r1-1", false, time.Now()); !errors.Is(err, errRemoved) {
		t.Fatalf("a start after the cleanup: %v", err)
	}
	if leave, err := a.enter("r1-1", true, time.Now()); err != nil {
		t.Fatal("a second cleanup is allowed")
	} else {
		leave()
	}
}

func TestRemovedAttemptsAreForgottenAfterADay(t *testing.T) {
	a := turns{byID: map[string]*turn{}}
	now := time.Now()
	leave, _ := a.enter("old-1", true, now.Add(-25*time.Hour))
	leave()
	leave, _ = a.enter("new-1", true, now)
	leave()
	if len(a.byID) != 1 || a.byID["new-1"] == nil {
		t.Fatalf("kept: %v", a.byID)
	}
}

func TestOnlyWhatMakesOrRemovesAContainerTakesATurn(t *testing.T) {
	for op, want := range map[string]bool{"test.start": true, "test.cleanup": true, "test.status": false, "test.logs": false, "cleanup.prune": false} {
		if got := Turn(op, `{"run":"r","attempt":"1"}`) != nil; got != want {
			t.Errorf("%s: %v", op, got)
		}
	}
}
