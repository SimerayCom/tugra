package client

import (
	"errors"
	"testing"

	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

func win(ts int64) *protocol.TrafficMetrics {
	return &protocol.TrafficMetrics{Type: "traffic_metrics", Ts: ts}
}

// Windows that could not get the write slot are kept and sent later, oldest first and each once: the hub sums them, so none
// may be lost and none sent twice.
func TestTrafficWindowsSurviveABusySlot(t *testing.T) {
	var p trafficPending
	var sent []int64
	busy := true
	send := func(v any) error {
		if busy {
			return errSlotBusy
		}
		sent = append(sent, v.(protocol.TrafficMetrics).Ts)
		return nil
	}
	for ts := int64(1); ts <= 3; ts++ {
		p.add(win(ts))
		p.flush(send)
	}
	if len(sent) != 0 || len(p.windows) != 3 {
		t.Fatalf("with a busy slot: sent=%v pending=%d, want nothing sent and 3 pending", sent, len(p.windows))
	}
	busy = false
	p.add(win(4))
	p.flush(send)
	if got := sent; len(got) != 4 || got[0] != 1 || got[1] != 2 || got[2] != 3 || got[3] != 4 || len(p.windows) != 0 {
		t.Fatalf("sent=%v pending=%d, want 1,2,3,4 in order and nothing pending", sent, len(p.windows))
	}
}

// The pending set is bounded: past it the oldest window goes, and a hard send error drops only that window.
func TestTrafficPendingIsBoundedAndHardErrorsDropTheWindow(t *testing.T) {
	var p trafficPending
	for ts := int64(1); ts <= trafficPendingMax+5; ts++ {
		p.add(win(ts))
	}
	if len(p.windows) != trafficPendingMax || p.windows[0].Ts != 6 {
		t.Fatalf("pending=%d first=%d, want %d windows starting at the 6th", len(p.windows), p.windows[0].Ts, trafficPendingMax)
	}
	calls := 0
	p.flush(func(any) error { calls++; return errors.New("socket closed") })
	if len(p.windows) != 0 || calls != trafficPendingMax {
		t.Fatalf("after hard errors: pending=%d calls=%d", len(p.windows), calls)
	}
}
