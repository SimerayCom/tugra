package testrun

import (
	"encoding/json"
	"errors"
	"sync"
	"time"
)

// turns puts the operations that make or remove one attempt's container one after another, and remembers which attempts were removed. A start
// whose answer was lost can still be at work when the hub cleans up: without this the container would appear after the cleanup said that
// nothing is left, in room that was given to another run.
type turns struct {
	mu   sync.Mutex
	byID map[string]*turn
}

type turn struct {
	mu      sync.Mutex
	users   int
	removed time.Time
}

const rememberRemoved = 24 * time.Hour

var errRemoved = errors.New("this attempt was already cleaned up")

var attempts = turns{byID: map[string]*turn{}}

// Turn returns what an operation must pass before it runs; nil for one that needs no turn.
func Turn(op, argsJSON string) func() (func(), error) {
	if op != "test.start" && op != "test.cleanup" {
		return nil
	}
	var args map[string]string
	_ = json.Unmarshal([]byte(argsJSON), &args) // the catalog has read them before
	return func() (func(), error) {
		return attempts.enter(args["run"]+"-"+args["attempt"], op == "test.cleanup", time.Now())
	}
}

func (a *turns) enter(id string, remove bool, now time.Time) (func(), error) {
	a.mu.Lock()
	for k, t := range a.byID {
		if t.users == 0 && now.Sub(t.removed) > rememberRemoved {
			delete(a.byID, k)
		}
	}
	t := a.byID[id]
	if t == nil {
		t = &turn{}
		a.byID[id] = t
	}
	t.users++
	if remove {
		t.removed = now // also for a start that is waiting for its turn now
	}
	a.mu.Unlock()

	t.mu.Lock()
	leave := func() {
		t.mu.Unlock()
		a.mu.Lock()
		t.users--
		a.mu.Unlock()
	}
	a.mu.Lock()
	gone := !remove && !t.removed.IsZero()
	a.mu.Unlock()
	if gone {
		leave()
		return nil, errRemoved
	}
	return leave, nil
}
