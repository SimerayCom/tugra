package client

import (
	"context"
	"errors"
	"time"
)

// outboxCap bounds how many replies may wait for the socket. A reply is a few hundred bytes (acks, command state, exit
// notices) — except for file and Coolify results, which are bounded by their own limits — so this is generous.
const outboxCap = 256

// errOutboxFull ends the session: replies the hub asked for are not dropped silently, and a hub that does not drain 256 of
// them is not healthy enough to keep.
var errOutboxFull = errors.New("hub reply queue overflow: the connection is not draining replies; reconnecting")

// outbox is the session's ordered queue of replies that the socket READER originates (command state, acks, exit notices,
// gate results). The reader must never wait for the write slot — while it does it answers no ping and the watchdog sees
// silence — so it only enqueues here, and one writer goroutine sends in order.
type outbox struct {
	ch    chan any
	abort func(error) // records the cause and aborts the socket
	done  chan struct{}
}

func newOutbox(abort func(error)) *outbox {
	return &outbox{ch: make(chan any, outboxCap), abort: abort, done: make(chan struct{})}
}

// put queues a reply without ever blocking. When the queue is full the session is ended with a recorded cause.
func (o *outbox) put(v any) error {
	select {
	case o.ch <- v:
		return nil
	default:
		o.abort(errOutboxFull)
		return errOutboxFull
	}
}

// run sends the queued replies in order until ctx ends.
func (o *outbox) run(ctx context.Context, send func(any) error) {
	defer close(o.done)
	for {
		select {
		case <-ctx.Done():
			return
		case v := <-o.ch:
			_ = send(v) // a failing write already ended the socket and recorded why
		}
	}
}

// drain waits (bounded) until everything queued has been handed to the socket: replies that were asked for just before the
// session ends — notably the endpoint-state reply that precedes a move to a new primary — still go out.
func (o *outbox) drain(s *sender, timeout time.Duration) {
	deadline := time.Now().Add(timeout)
	for len(o.ch) > 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	// The writer may be in the middle of the last one: taking the write slot waits for it.
	t := time.NewTimer(time.Until(deadline))
	defer t.Stop()
	select {
	case s.sem <- struct{}{}:
		<-s.sem
	case <-t.C:
	}
}
