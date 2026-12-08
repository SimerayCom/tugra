package client

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/config"
	"github.com/SimerayCom/tugra/agent/internal/endpoints"
	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

func ackRig(t *testing.T) (config.Config, func(bool, string) protocol.HubEndpointState) {
	t.Helper()
	mgr, err := endpoints.Open("", endpoints.Endpoint{URL: "wss://old.example.com/agent"}, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Apply(3, []endpoints.Endpoint{{URL: "wss://new.example.com/agent"}, {URL: "wss://old.example.com/agent"}}); err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{HubURL: "wss://old.example.com/agent", Endpoints: mgr}
	return cfg, func(ok bool, why string) protocol.HubEndpointState {
		return protocol.HubEndpointState{Type: "hub_endpoint_state", Rev: mgr.Rev(), Accepted: ok, Error: why}
	}
}

// The planned move starts only after the acknowledgement was written — however long that takes while the socket keeps moving.
func TestMoveWaitsForTheAckWriteAsLongAsTheSocketIsHealthy(t *testing.T) {
	cfg, state := ackRig(t)
	written := make(chan error, 1)
	ack := func(any) (<-chan error, error) { return written, nil }
	switchReq := make(chan struct{}, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go ackThenMove(ctx, cfg, state, ack, func() bool { return true }, 10*time.Millisecond, switchReq)
	select {
	case <-switchReq:
		t.Fatal("moved before the acknowledgement was written")
	case <-time.After(300 * time.Millisecond): // thirty polls of a healthy, busy socket
	}
	written <- nil
	select {
	case <-switchReq:
	case <-time.After(2 * time.Second):
		t.Fatal("did not move after the acknowledgement was written")
	}
}

// A failed write or a stalled socket means the session is ending: no move is requested (the supervisor redials the published
// primary by itself).
func TestNoMoveWhenTheAckWriteFailsOrTheSocketStalls(t *testing.T) {
	cfg, state := ackRig(t)
	for name, tc := range map[string]struct {
		ack     func(any) (<-chan error, error)
		healthy bool
	}{
		"write failed": {func(any) (<-chan error, error) {
			c := make(chan error, 1)
			c <- errors.New("socket gone")
			return c, nil
		}, true},
		"socket stalled": {func(any) (<-chan error, error) { return make(chan error), nil }, false},
	} {
		switchReq := make(chan struct{}, 1)
		ctx, cancel := context.WithCancel(context.Background())
		go ackThenMove(ctx, cfg, state, tc.ack, func() bool { return tc.healthy }, 10*time.Millisecond, switchReq)
		select {
		case <-switchReq:
			t.Fatalf("%s: a move was requested", name)
		case <-time.After(250 * time.Millisecond):
		}
		cancel()
	}
}

// A full reply queue on a healthy socket is retried, not treated as a reason to move at once.
func TestFullQueueIsRetriedWhileTheSocketIsHealthy(t *testing.T) {
	cfg, state := ackRig(t)
	calls := 0
	ack := func(any) (<-chan error, error) {
		calls++
		if calls < 4 {
			return nil, errOutboxFull
		}
		c := make(chan error, 1)
		c <- nil
		return c, nil
	}
	switchReq := make(chan struct{}, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go ackThenMove(ctx, cfg, state, ack, func() bool { return true }, 50*time.Millisecond, switchReq)
	select {
	case <-switchReq:
	case <-time.After(3 * time.Second):
		t.Fatal("never moved after the queue drained")
	}
	if calls < 4 {
		t.Fatalf("moved after %d queue attempts, want it to wait for the queue", calls)
	}
}
