package client

import (
	"errors"
	"log"

	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

// trafficPendingMax bounds how many closed windows wait for the write slot (one per minute: ten minutes of a busy socket).
const trafficPendingMax = 10

// trafficPending holds visitor-traffic windows that could not be sent because the write slot stayed busy. Every window is
// disjoint and the hub sums them additively, so a skipped window is kept as it is and sent on the next opportunity — oldest
// first, each exactly once — instead of being lost with the aborted attempt. Driven by one goroutine (the traffic loop).
type trafficPending struct {
	windows []*protocol.TrafficMetrics
}

// add queues a window just closed by the collector. Beyond the bound the OLDEST window is dropped (and logged).
func (p *trafficPending) add(w *protocol.TrafficMetrics) {
	if w == nil {
		return
	}
	if len(p.windows) >= trafficPendingMax {
		log.Printf("traffic: the hub connection stayed busy for %d windows; dropping the oldest one", trafficPendingMax)
		p.windows = p.windows[1:]
	}
	p.windows = append(p.windows, w)
}

// flush sends the queued windows in order. A busy slot stops it and keeps the rest for next time; any other error means the
// socket is going away, so that window is dropped (it can never be replayed on a new connection without risking a double count
// if the write had in fact reached the hub).
func (p *trafficPending) flush(send func(any) error) {
	for len(p.windows) > 0 {
		err := send(*p.windows[0])
		if errors.Is(err, errSlotBusy) {
			return
		}
		p.windows = p.windows[1:]
	}
}
