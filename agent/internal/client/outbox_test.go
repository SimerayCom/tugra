package client

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

// A full queue is a burst until the socket proves it is stalled: it alone neither ends the session nor aborts anything; only a
// full queue with no byte written for the stall window does, with a recorded cause. Replies that did not fit are counted.
func TestFullQueueEndsTheSessionOnlyWhenTheTransportIsStalled(t *testing.T) {
	var idle atomic.Int64 // nanoseconds the socket has been silent
	var cause atomic.Pointer[error]
	o := newOutbox(func(err error) { cause.CompareAndSwap(nil, &err) }, func() time.Duration { return time.Duration(idle.Load()) })
	for i := 0; i < outboxCap; i++ {
		if err := o.put(i); err != nil {
			t.Fatalf("put %d: %v", i, err)
		}
	}
	if err := o.put("one too many"); !errors.Is(err, errOutboxFull) || o.lost.Load() != 1 {
		t.Fatalf("overflow: err=%v lost=%d, want errOutboxFull and one lost", err, o.lost.Load())
	}
	if cause.Load() != nil {
		t.Fatalf("a full queue alone aborted the session: %v", *cause.Load())
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go o.watch(ctx, 100*time.Millisecond)
	time.Sleep(300 * time.Millisecond) // full, but bytes are still moving (idle stays 0)
	if cause.Load() != nil {
		t.Fatalf("a full but progressing queue aborted the session: %v", *cause.Load())
	}
	idle.Store(int64(time.Second)) // now the socket has stopped
	deadline := time.Now().Add(2 * time.Second)
	for cause.Load() == nil && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if c := cause.Load(); c == nil || !errors.Is(*c, errOutboxFull) {
		t.Fatalf("a full queue on a stalled socket must end the session with errOutboxFull, got %v", c)
	}
}

// Admission closes at outboxAdmit; the queue still has headroom for the busy answers.
func TestAdmissionClosesBeforeTheQueueIsFull(t *testing.T) {
	o := newOutbox(func(error) {}, func() time.Duration { return 0 })
	for i := 0; i < outboxAdmit; i++ {
		if !o.admit() {
			t.Fatalf("admission closed early at %d", i)
		}
		_ = o.put(i)
	}
	if o.admit() {
		t.Fatal("admission still open at the limit")
	}
	for i := 0; i < outboxCap-outboxAdmit; i++ {
		if err := o.put("busy"); err != nil {
			t.Fatalf("no headroom for busy reply %d: %v", i, err)
		}
	}
}

// putAck tells the result of writing that very reply; drain reports a leftover honestly.
func TestPutAckCompletesWithTheWriteResultAndDrainReports(t *testing.T) {
	o := newOutbox(func(error) {}, func() time.Duration { return 0 })
	done, err := o.putAck("x")
	if err != nil {
		t.Fatal(err)
	}
	if err := o.drain(50 * time.Millisecond); err == nil {
		t.Fatal("drain reported success with an unsent reply")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	want := errors.New("socket gone")
	go o.run(ctx, func(any) error { return want })
	select {
	case got := <-done:
		if !errors.Is(got, want) {
			t.Fatalf("ack result = %v, want the write's error", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the ack never completed")
	}
	if err := o.drain(time.Second); err != nil {
		t.Fatalf("drain after everything was written: %v", err)
	}
}
