package client

import (
	"errors"
	"regexp"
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
		p.flush(send, false)
	}
	if len(sent) != 0 || len(p.windows) != 3 {
		t.Fatalf("with a busy slot: sent=%v pending=%d, want nothing sent and 3 pending", sent, len(p.windows))
	}
	busy = false
	p.add(win(4))
	p.flush(send, false)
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
	if len(p.windows) != trafficPendingMax || p.windows[0].w.Ts != 6 {
		t.Fatalf("pending=%d first=%d, want %d windows starting at the 6th", len(p.windows), p.windows[0].w.Ts, trafficPendingMax)
	}
	calls := 0
	p.flush(func(any) error { calls++; return errors.New("socket closed") }, false)
	if len(p.windows) != 0 || calls != trafficPendingMax {
		t.Fatalf("after hard errors: pending=%d calls=%d", len(p.windows), calls)
	}
}

// A hub that counts each window id once (HubFeatureTrafficWindowIDs): a window whose send failed is kept and sent again, with
// the same id, instead of being lost; the hub's receipt makes the second arrival a no-op if the first did arrive.
func TestTrafficWindowIsResentWithItsIDWhenTheHubCountsIDsOnce(t *testing.T) {
	var p trafficPending
	w := win(1)
	w.WindowID = "0123456789abcdef-1"
	p.add(w)
	p.flush(func(any) error { return errors.New("socket closed") }, true)
	if len(p.windows) != 1 {
		t.Fatalf("after a failed send to an id-counting hub the window must be kept, pending=%d", len(p.windows))
	}
	var got []protocol.TrafficMetrics
	p.flush(func(v any) error { got = append(got, v.(protocol.TrafficMetrics)); return nil }, true)
	if len(got) != 1 || got[0].WindowID != "0123456789abcdef-1" || len(p.windows) != 0 {
		t.Fatalf("resent=%v pending=%d, want the same window once with its id", got, len(p.windows))
	}
}

// A window that may already have arrived is never sent to a hub that cannot recognise it (an older hub after a reconnect): it
// would be counted twice. It is dropped, as an older agent drops it.
func TestAWindowThatMayHaveArrivedIsNotResentToAHubWithoutIDs(t *testing.T) {
	var p trafficPending
	w := win(1)
	w.WindowID = "0123456789abcdef-1"
	p.add(w)
	p.add(win(2))
	p.flush(func(any) error { return errors.New("socket closed") }, true) // the first fails and is kept; the second waits behind it
	var got []int64
	p.flush(func(v any) error { got = append(got, v.(protocol.TrafficMetrics).Ts); return nil }, false)
	if len(got) != 1 || got[0] != 2 || len(p.windows) != 0 {
		t.Fatalf("sent=%v pending=%d, want only the never-tried window 2", got, len(p.windows))
	}
}

func TestTrafficWindowIDsAreUniquePerProcess(t *testing.T) {
	re := regexp.MustCompile(`^[0-9a-f]{16}-[0-9]+$`)
	a, b := nextTrafficWindowID(), nextTrafficWindowID()
	if !re.MatchString(a) || !re.MatchString(b) || a == b {
		t.Fatalf("ids %q %q, want <16 hex>-<seq>, different", a, b)
	}
}
