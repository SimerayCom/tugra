package client

import (
	"context"
	"errors"
	"sync"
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

// Admission closes at outboxAdmit: past it a lookup gets no reservation and is answered "busy" instead.
func TestAdmissionClosesBeforeTheLaneIsFull(t *testing.T) {
	o := newOutbox(func(error) {}, func() time.Duration { return 0 })
	for i := 0; i < outboxAdmit; i++ {
		if !o.reserve() {
			t.Fatalf("admission closed early at %d", i)
		}
	}
	if o.reserve() {
		t.Fatal("admission still open at the limit")
	}
	for i := 0; i < outboxCap-outboxAdmit; i++ {
		if err := o.put("busy"); err != nil {
			t.Fatalf("no headroom for busy reply %d: %v", i, err)
		}
	}
}

// A reply whose lookup was admitted can never be dropped: the reservation is counted against the lane, so however the lane is
// filled by other (unreserved) replies, every reserved reply still gets in.
func TestReservedRepliesAreNeverDropped(t *testing.T) {
	o := newOutbox(func(error) {}, func() time.Duration { return 0 })
	reserved := 0
	for o.reserve() {
		reserved++
	}
	// other small replies fill everything that is left, then more are refused
	accepted := 0
	for i := 0; i < outboxCap*2; i++ {
		if o.put(i) == nil {
			accepted++
		}
	}
	if accepted != outboxCap-reserved {
		t.Fatalf("unreserved replies accepted = %d, want %d (the lane minus the reservations)", accepted, outboxCap-reserved)
	}
	for i := 0; i < reserved; i++ {
		o.putReserved(i) // must not block and must not fail; a hang here would be the bug
	}
	if got := len(o.ctl); got != outboxCap {
		t.Fatalf("control lane holds %d replies, want %d", got, outboxCap)
	}
}

// Small control replies go first and bulk results cannot fill the lane they need: with a bulk message being written, a later
// control reply is sent before the bulk ones queued ahead of it.
func TestControlRepliesOvertakeQueuedBulkOnes(t *testing.T) {
	o := newOutbox(func(error) {}, func() time.Duration { return 0 })
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var order []string
	var mu sync.Mutex
	release := make(chan struct{})
	started := make(chan struct{})
	send := func(v any) error {
		mu.Lock()
		first := len(order) == 0
		order = append(order, v.(string))
		mu.Unlock()
		if first {
			close(started)
			<-release // the first (bulk) message is "in flight"
		}
		return nil
	}
	_ = o.putBulk("bulk-1")
	go o.run(ctx, send)
	<-started
	_ = o.putBulk("bulk-2")
	_ = o.put("control-1")
	_ = o.put("control-2")
	close(release)
	if err := o.drain(2 * time.Second); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{"bulk-1", "control-1", "control-2", "bulk-2"}
	for i := range want {
		if order[i] != want[i] {
			t.Fatalf("send order = %v, want %v", order, want)
		}
	}
}

// Bulk results cannot take the control lane's room: filling the bulk lane leaves every control slot free.
func TestBulkLaneCannotCrowdOutControlReplies(t *testing.T) {
	o := newOutbox(func(error) {}, func() time.Duration { return 0 })
	for i := 0; i < outboxBulkCap+10; i++ {
		_ = o.putBulk(i)
	}
	if o.lost.Load() != 10 {
		t.Fatalf("lost bulk replies = %d, want 10", o.lost.Load())
	}
	for i := 0; i < outboxAdmit; i++ {
		if !o.reserve() {
			t.Fatalf("control admission closed at %d because bulk replies filled their own lane", i)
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
