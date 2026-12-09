package client

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/config"
	"github.com/SimerayCom/tugra/agent/internal/endpoints"
	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

// errEndpointSwitch ends a session because the hub pushed a new primary: the supervisor redials, primary first.
var errEndpointSwitch = errors.New("hub endpoint list changed; reconnecting to the new primary")

// errPrimaryBack ends a session on a fallback endpoint because the primary answers again.
var errPrimaryBack = errors.New("primary hub endpoint is reachable again; returning to it")

// primaryProbeInterval is how often a session on a fallback endpoint checks whether the primary is back.
var primaryProbeInterval = 2 * time.Minute

// maxProbeBackoff caps how far a primary that keeps failing its real handshake pushes the next probe out.
const maxProbeBackoff = 30 * time.Minute

// bootstrapURL / bootstrapPin are what a self-update passes on as TUGRA_HUB / TUGRA_HUB_PIN: always the install-time
// endpoint, never a hub-pushed one, so the recreated agent recognises its own persisted list and keeps it.
func bootstrapURL(cfg config.Config) string {
	if cfg.Endpoints != nil {
		if b := cfg.Endpoints.Bootstrap(); b.URL != "" {
			return b.URL
		}
	}
	return cfg.HubURL
}

func bootstrapPin(cfg config.Config) string {
	if cfg.Endpoints != nil {
		if b := cfg.Endpoints.Bootstrap(); b.URL != "" {
			return b.Pin
		}
	}
	return cfg.HubPin
}

// commandEnvFor is commandEnv plus, for a pinned (self-signed) hub, the path of its pinned certificate so a `backup`
// command's curl trusts exactly that certificate and nothing else.
func commandEnvFor(cfg config.Config, capability string) []string {
	env := commandEnv(cfg.HubURL, capability)
	if env != nil && capability == "backup" && cfg.HubPin != "" && cfg.CACertPath != "" {
		if _, err := os.Stat(cfg.CACertPath); err == nil {
			env = append(env, "TUGRA_HUB_CACERT="+cfg.CACertPath)
		}
	}
	return env
}

// handleHubEndpoints applies a signed "hub_endpoints" frame. Order matters and is fail-closed:
//
//  1. the signature must verify against the PINNED hub key, over the agent's OWN server id (a frame signed for another
//     server never verifies) — a forged or unsigned frame changes nothing;
//  2. the list must be well-formed and transport-safe (see endpoints.Manager.Apply) and not older than the accepted one;
//  3. only then is it persisted, and the session is told to redial when the primary changed.
//
// The result is always reported back (accepted, or why not), so the hub never has to guess. A save that is still running when
// Apply stops waiting is reported as "pending" — not as a rejection — and the real outcome follows when the worker is done.
//
// A move to a new primary starts only after the acknowledgement for it has actually been WRITTEN to the socket (ack returns a
// channel that completes with that write's result): the hub must learn the list was accepted before the connection it learned
// it on goes away. The wait is on its own goroutine — the socket reader keeps reading — and lasts as long as the socket keeps
// moving bytes (healthy), however long a large message ahead of it takes; a full reply queue is retried the same way. If the
// write fails or the socket stalls the session is ending anyway and the supervisor redials the already published primary.
func handleHubEndpoints(ctx context.Context, cfg config.Config, store *config.Store, hubPub ed25519.PublicKey, proofOK bool, m protocol.ServerMsg,
	send func(any) error, ack func(any) (<-chan error, error), healthy func() bool, poll time.Duration, switchReq chan<- struct{}) {
	if cfg.Endpoints == nil {
		return
	}
	state := func(accepted bool, why string) protocol.HubEndpointState {
		return protocol.HubEndpointState{
			Type: "hub_endpoint_state", Rev: cfg.Endpoints.Rev(), Active: cfg.HubURL,
			Primary: cfg.Endpoints.Primary().URL, Accepted: accepted, Error: why,
		}
	}
	reply := func(accepted bool, why string) { _ = send(state(accepted, why)) }
	if !protocol.VerifySig(hubPub, protocol.CanonicalHubEndpoints(store.ServerID, m.Rev, m.EndpointsJSON), m.Sig) {
		fmt.Fprintln(os.Stderr, "rejected hub_endpoints: invalid or missing hub signature")
		reply(false, "invalid signature")
		return
	}
	var list []endpoints.Endpoint
	if err := json.Unmarshal([]byte(m.EndpointsJSON), &list); err != nil {
		fmt.Fprintln(os.Stderr, "rejected hub_endpoints: malformed list")
		reply(false, "malformed list")
		return
	}
	// finish runs once the list is committed and published: remember the proof, acknowledge, and move if the primary changed.
	finish := func(changed bool) {
		// A hub that signs endpoint lists also proves its identity: from now on a reply without a proof is refused.
		if proofOK && !store.HubProof {
			store.HubProof = true
			_ = store.Save()
		}
		if !(changed && cfg.Endpoints.Primary().URL != cfg.HubURL) {
			reply(true, "")
			return
		}
		go ackThenMove(ctx, cfg, state, ack, healthy, poll, switchReq)
	}
	changed, err := cfg.Endpoints.Apply(m.Rev, list)
	switch {
	case errors.Is(err, endpoints.ErrSavePending):
		log.Printf("hub endpoints: saving revision %d is taking long; reporting it pending, the outcome follows", m.Rev)
		reply(false, "pending: the list is still being saved")
		done := cfg.Endpoints.Pending()
		go func() {
			select {
			case res := <-done:
				if res.Err != nil {
					fmt.Fprintln(os.Stderr, "rejected hub_endpoints (late save failed):", res.Err)
					reply(false, res.Err.Error())
					return
				}
				finish(res.Changed)
			case <-ctx.Done():
			}
		}()
		return
	case err != nil:
		fmt.Fprintln(os.Stderr, "rejected hub_endpoints:", err)
		reply(false, err.Error())
		return
	}
	finish(changed)
}

// ackThenMove queues the acknowledgement for the published list, waits until it was written, then asks the session to move.
func ackThenMove(ctx context.Context, cfg config.Config, state func(bool, string) protocol.HubEndpointState,
	ack func(any) (<-chan error, error), healthy func() bool, poll time.Duration, switchReq chan<- struct{}) {
	poll = max(poll, 5*time.Millisecond)
	var done <-chan error
	for {
		var err error
		if done, err = ack(state(true, "")); err == nil {
			break
		}
		if !healthy() {
			log.Printf("hub endpoints: the acknowledgement could not be queued (%v) and the socket is stalled; the session is ending and will redial the new primary", err)
			return
		}
		select { // the queue is full but the socket moves: it will drain
		case <-ctx.Done():
			return
		case <-time.After(poll / 10):
		}
	}
	for {
		select {
		case werr := <-done:
			if werr != nil {
				log.Printf("hub endpoints: the acknowledgement was not delivered (%v); the session is ending and will redial the new primary", werr)
				return
			}
			if cfg.Endpoints.Primary().URL != cfg.HubURL {
				select {
				case switchReq <- struct{}{}:
				default:
				}
			}
			return
		case <-ctx.Done():
			return // the session is over; the supervisor redials by itself
		case <-time.After(poll):
			if !healthy() {
				log.Printf("hub endpoints: the acknowledgement is not written and the socket stalled; the session is ending and will redial the new primary")
				return
			}
		}
	}
}
