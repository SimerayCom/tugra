package client

import (
	"errors"
	"testing"
)

// The reply queue never blocks and never drops silently: past its bound it ends the session with a recorded cause.
func TestOutboxOverflowEndsTheSession(t *testing.T) {
	var cause error
	o := newOutbox(func(err error) { cause = err })
	for i := 0; i < outboxCap; i++ {
		if err := o.put(i); err != nil {
			t.Fatalf("put %d: %v", i, err)
		}
	}
	if err := o.put("one too many"); !errors.Is(err, errOutboxFull) || !errors.Is(cause, errOutboxFull) {
		t.Fatalf("overflow: err=%v cause=%v, want errOutboxFull for both", err, cause)
	}
}
