package client

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"sync"
	"sync/atomic"

	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

// trafficPendingMax bounds how many closed windows wait to be sent (one per minute: ten minutes of a busy or broken socket).
const trafficPendingMax = 10

// trafficPending holds visitor-traffic windows that could not be sent yet. Every window is disjoint and the hub sums them, so a
// window must never be lost and never be counted twice:
//   - a busy write slot keeps the window for the next opportunity (oldest first, each once);
//   - any other send error means the socket is going away. A hub that counts each window id once (HubFeatureTrafficWindowIDs)
//     gets the window again later, with the same id (its receipt makes a second arrival a no-op). An older hub cannot tell, so
//     the window is dropped there, as before;
//   - a window that may already have arrived is never sent to a hub that cannot recognise it (an older hub after a reconnect).
//
// The agent keeps one set for the whole process (trafficOutbox), so a window survives a reconnect.
type trafficPending struct {
	mu      sync.Mutex
	windows []*pendingWindow
}

type pendingWindow struct {
	w *protocol.TrafficMetrics
	// tried: a send of this window failed in a way that may still have delivered it
	tried bool
}

// trafficOutbox is the process-wide set (a reconnect starts a new collector, never a new set).
var trafficOutbox = &trafficPending{}

// add queues a window just closed by the collector. Beyond the bound the OLDEST window is dropped (and logged).
func (p *trafficPending) add(w *protocol.TrafficMetrics) {
	if w == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.windows) >= trafficPendingMax {
		log.Printf("traffic: %d windows are waiting for the hub; dropping the oldest one", trafficPendingMax)
		p.windows = p.windows[1:]
	}
	p.windows = append(p.windows, &pendingWindow{w: w})
}

// flush sends the queued windows in order. idsCounted: the connected hub counts each window id once.
func (p *trafficPending) flush(send func(any) error, idsCounted bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for len(p.windows) > 0 {
		head := p.windows[0]
		if head.tried && (!idsCounted || head.w.WindowID == "") {
			// it may have arrived, and this hub could count it again
			p.windows = p.windows[1:]
			continue
		}
		err := send(*head.w)
		if errors.Is(err, errSlotBusy) {
			return
		}
		if err != nil && idsCounted && head.w.WindowID != "" {
			head.tried = true
			return
		}
		p.windows = p.windows[1:]
	}
}

var (
	trafficBootID = newTrafficBootID()
	trafficSeq    atomic.Uint64
)

func newTrafficBootID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return "0000000000000000"
	}
	return hex.EncodeToString(b)
}

// nextTrafficWindowID: "<boot id>-<sequence>", unique for this agent process.
func nextTrafficWindowID() string {
	return fmt.Sprintf("%s-%d", trafficBootID, trafficSeq.Add(1))
}

// hubCountsTrafficIDs: the hub said (enrolled/auth_ok) that it counts each traffic window id once.
func hubCountsTrafficIDs(features []string) bool {
	for _, f := range features {
		if f == protocol.HubFeatureTrafficWindowIDs {
			return true
		}
	}
	return false
}
