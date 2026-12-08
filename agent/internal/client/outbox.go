package client

import (
	"context"
	"errors"
	"fmt"
	"log"
	"sync/atomic"
	"time"
)

const (
	// outboxCap bounds how many replies may wait for the socket. A reply is a few hundred bytes (acks, command state, exit
	// notices) — except for file and Coolify results, which are bounded by their own limits and admission.
	outboxCap = 256
	// outboxAdmit is where admission closes: a request that would produce a reply is answered "busy" instead of being worked
	// on once this many replies are already waiting. The rest (up to outboxCap) is headroom for those busy replies and for
	// the results of work that was admitted earlier.
	outboxAdmit = outboxCap * 3 / 4
)

// errOutboxFull is returned for a reply that could not be queued. The queue being full does not end the session by itself —
// a burst is not a stalled transport — only a full queue whose socket makes no progress does (see watch).
var errOutboxFull = errors.New("hub reply queue overflow: the connection is not draining replies")

type outItem struct {
	v    any
	done chan error // non-nil: told the result of writing this very item
}

// outbox is the session's ordered queue of replies that the socket READER originates (command state, acks, exit notices,
// gate results). The reader must never wait for the write slot — while it does it answers no ping and the watchdog sees
// silence — so it only enqueues here, and one writer goroutine sends in order.
type outbox struct {
	ch      chan outItem
	abort   func(error)          // records the cause and aborts the socket
	idleOut func() time.Duration // how long no byte has left the socket
	done    chan struct{}
	open    atomic.Int64 // replies queued or being written (not yet fully handed to the socket)
	lost    atomic.Int64 // replies that found the queue full
}

func newOutbox(abort func(error), idleOut func() time.Duration) *outbox {
	return &outbox{ch: make(chan outItem, outboxCap), abort: abort, idleOut: idleOut, done: make(chan struct{})}
}

// admit reports whether the queue has room for another request that will produce a reply.
func (o *outbox) admit() bool { return o.open.Load() < outboxAdmit }

// put queues a reply without ever blocking.
func (o *outbox) put(v any) error {
	_, err := o.enqueue(outItem{v: v})
	return err
}

// putAck queues a reply and returns a channel that receives the result of writing it.
func (o *outbox) putAck(v any) (<-chan error, error) {
	d := make(chan error, 1)
	if _, err := o.enqueue(outItem{v: v, done: d}); err != nil {
		return nil, err
	}
	return d, nil
}

func (o *outbox) enqueue(it outItem) (outItem, error) {
	o.open.Add(1)
	select {
	case o.ch <- it:
		return it, nil
	default:
		o.open.Add(-1)
		if n := o.lost.Add(1); n == 1 || n%100 == 0 {
			log.Printf("hub reply queue full (%d replies waiting): %d reply(ies) could not be queued", outboxCap, n)
		}
		return it, errOutboxFull
	}
}

// run sends the queued replies in order until ctx ends.
func (o *outbox) run(ctx context.Context, send func(any) error) {
	defer close(o.done)
	for {
		select {
		case <-ctx.Done():
			return
		case it := <-o.ch:
			err := send(it.v) // a failing write already ended the socket and recorded why
			if it.done != nil {
				it.done <- err
			}
			o.open.Add(-1)
		}
	}
}

// watch ends the session when the queue is full AND the socket has moved no byte for stall: only then is the transport
// stalled rather than merely busy with a burst.
func (o *outbox) watch(ctx context.Context, stall time.Duration) {
	t := time.NewTicker(max(stall/4, 5*time.Millisecond))
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if len(o.ch) == cap(o.ch) && o.idleOut() >= stall {
				o.abort(fmt.Errorf("%w: %d replies waiting and nothing written for %s; reconnecting", errOutboxFull, cap(o.ch), stall))
				return
			}
		}
	}
}

// drain waits (bounded) until every queued reply has been handed to the socket, and reports how it went: replies asked for just
// before the session ends still go out.
func (o *outbox) drain(timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for o.open.Load() > 0 {
		if time.Now().After(deadline) {
			return fmt.Errorf("%d reply(ies) were still unsent after %s", o.open.Load(), timeout)
		}
		time.Sleep(5 * time.Millisecond)
	}
	return nil
}
