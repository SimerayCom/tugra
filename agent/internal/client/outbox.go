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
	// outboxCap bounds the CONTROL lane: the small replies the hub waits on (command state, acknowledgements, exit notices).
	outboxCap = 256
	// outboxAdmit is where admission closes: a lookup is reserved a slot (reserve) only while fewer than this many control
	// replies are queued or reserved; beyond it the request is answered "busy". The rest (up to outboxCap) is headroom for the
	// busy answers and the other small replies.
	outboxAdmit = outboxCap * 3 / 4
	// outboxBulkCap bounds the BULK lane: results of file and Coolify operations, whose size is bounded by their own gates.
	outboxBulkCap = 64
)

// errOutboxFull is returned for a reply that could not be queued. The queue being full does not end the session by itself —
// a burst is not a stalled transport — only a full control lane whose socket makes no progress does (see watch).
var errOutboxFull = errors.New("hub reply queue overflow: the connection is not draining replies")

type outItem struct {
	v    any
	done chan error // non-nil: told the result of writing this very item
}

// outbox is the session's queue of replies that the socket READER originates. The reader must never wait for the write slot —
// while it does it answers no ping and the watchdog sees silence — so it only enqueues here, and one writer goroutine sends.
//
// There are two lanes, each ordered, so a burst of bulk results can neither fill the queue that small control replies need
// nor sit in front of them: the writer takes a control reply whenever one is waiting, and a bulk reply only when none is. (A
// message already being written cannot be preempted — WebSocket data messages do not interleave — so a control reply waits
// for at most the one bulk message in flight.) A lookup that was ADMITTED holds a reservation (reserve) for its reply through
// the write, so its reply can never find the lane full.
type outbox struct {
	ctl      chan outItem
	bulk     chan outItem
	abort    func(error)          // records the cause and aborts the socket
	idleOut  func() time.Duration // how long no byte has left the socket
	done     chan struct{}
	ctlOpen  atomic.Int64 // control replies queued, reserved or being written
	bulkOpen atomic.Int64
	lost     atomic.Int64 // replies that found their lane full
}

func newOutbox(abort func(error), idleOut func() time.Duration) *outbox {
	return &outbox{ctl: make(chan outItem, outboxCap), bulk: make(chan outItem, outboxBulkCap), abort: abort, idleOut: idleOut, done: make(chan struct{})}
}

// reserve claims control-lane capacity for the reply of a request that is about to be worked on. It fails (the caller answers
// "busy" with put) once outboxAdmit replies are queued or reserved. Every successful reserve must be matched by exactly one
// putReserved.
func (o *outbox) reserve() bool {
	for {
		n := o.ctlOpen.Load()
		if n >= outboxAdmit {
			return false
		}
		if o.ctlOpen.CompareAndSwap(n, n+1) {
			return true
		}
	}
}

// putReserved queues the reply a reserve was taken for. It never fails: the reservation is counted against outboxCap, and
// unreserved replies (put) stop being accepted once outboxCap is reached.
func (o *outbox) putReserved(v any) {
	o.ctl <- outItem{v: v} // capacity is guaranteed by the reservation: ctlOpen <= outboxCap == cap(ctl)
}

// put queues a small control reply without ever blocking.
func (o *outbox) put(v any) error {
	return o.enqueueCtl(outItem{v: v})
}

// putAck queues a control reply and returns a channel that receives the result of writing it.
func (o *outbox) putAck(v any) (<-chan error, error) {
	d := make(chan error, 1)
	if err := o.enqueueCtl(outItem{v: v, done: d}); err != nil {
		return nil, err
	}
	return d, nil
}

func (o *outbox) enqueueCtl(it outItem) error {
	for {
		n := o.ctlOpen.Load()
		if n >= outboxCap {
			o.noteLost("control", outboxCap)
			return errOutboxFull
		}
		if o.ctlOpen.CompareAndSwap(n, n+1) {
			break
		}
	}
	o.ctl <- it
	return nil
}

// putBulk queues a large reply (a file or Coolify result) on the bulk lane without ever blocking.
func (o *outbox) putBulk(v any) error {
	o.bulkOpen.Add(1)
	select {
	case o.bulk <- outItem{v: v}:
		return nil
	default:
		o.bulkOpen.Add(-1)
		o.noteLost("bulk", outboxBulkCap)
		return errOutboxFull
	}
}

func (o *outbox) noteLost(lane string, cap int) {
	if n := o.lost.Add(1); n == 1 || n%100 == 0 {
		log.Printf("hub reply queue (%s lane) full (%d replies waiting): %d reply(ies) could not be queued", lane, cap, n)
	}
}

// run sends the queued replies until ctx ends: control replies first, in order, then bulk replies in order.
func (o *outbox) run(ctx context.Context, send func(any) error) {
	defer close(o.done)
	for {
		var it outItem
		bulk := false
		select {
		case it = <-o.ctl:
		default:
			select {
			case <-ctx.Done():
				return
			case it = <-o.ctl:
			case it = <-o.bulk:
				bulk = true
			}
		}
		err := send(it.v) // a failing write already ended the socket and recorded why
		if it.done != nil {
			it.done <- err
		}
		if bulk {
			o.bulkOpen.Add(-1)
		} else {
			o.ctlOpen.Add(-1)
		}
	}
}

// watch ends the session when the control lane is full AND the socket has moved no byte for stall: only then is the
// transport stalled rather than merely busy with a burst.
func (o *outbox) watch(ctx context.Context, stall time.Duration) {
	t := time.NewTicker(max(stall/4, 5*time.Millisecond))
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if len(o.ctl) == cap(o.ctl) && o.idleOut() >= stall {
				o.abort(fmt.Errorf("%w: %d replies waiting and nothing written for %s; reconnecting", errOutboxFull, cap(o.ctl), stall))
				return
			}
		}
	}
}

// drain waits (bounded) until every queued reply has been handed to the socket, and reports how it went: replies asked for just
// before the session ends still go out.
func (o *outbox) drain(timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for o.ctlOpen.Load()+o.bulkOpen.Load() > 0 {
		if time.Now().After(deadline) {
			return fmt.Errorf("%d reply(ies) were still unsent after %s", o.ctlOpen.Load()+o.bulkOpen.Load(), timeout)
		}
		time.Sleep(5 * time.Millisecond)
	}
	return nil
}
