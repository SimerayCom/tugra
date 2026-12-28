// Package client runs the agent's outbound WebSocket session to the hub.
package client

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"slices"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/config"
	"github.com/SimerayCom/tugra/agent/internal/coolify"
	"github.com/SimerayCom/tugra/agent/internal/dockerstats"
	"github.com/SimerayCom/tugra/agent/internal/drains"
	"github.com/SimerayCom/tugra/agent/internal/endpoints"
	"github.com/SimerayCom/tugra/agent/internal/exec"
	"github.com/SimerayCom/tugra/agent/internal/fsd"
	"github.com/SimerayCom/tugra/agent/internal/hostinfo"
	"github.com/SimerayCom/tugra/agent/internal/journal"
	"github.com/SimerayCom/tugra/agent/internal/keys"
	"github.com/SimerayCom/tugra/agent/internal/logs"
	"github.com/SimerayCom/tugra/agent/internal/metrics"
	"github.com/SimerayCom/tugra/agent/internal/opcatalog"
	"github.com/SimerayCom/tugra/agent/internal/probe"
	"github.com/SimerayCom/tugra/agent/internal/protocol"
	"github.com/SimerayCom/tugra/agent/internal/selfupdate"
	"github.com/SimerayCom/tugra/agent/internal/terminal"
	"github.com/SimerayCom/tugra/agent/internal/testrun"
	"github.com/SimerayCom/tugra/agent/internal/traffic"
	"github.com/SimerayCom/tugra/agent/internal/xfer"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

const (
	metricsInterval        = 5 * time.Second
	containerStatsInterval = 15 * time.Second // per-container `docker stats` — slower than host metrics
	commandTimeout         = 20 * time.Second
	trafficInterval        = 60 * time.Second // proxy access-log -> per-domain traffic summary window
	hostInfoInterval       = 12 * time.Hour   // refresh hardware/OS inventory periodically
	fsOpTimeout            = 30 * time.Second // hard wall-clock bound on one sandboxed file op

	readerJoinTimeout = 10 * time.Second // how long teardown waits for the socket reader to finish its current handler

	dialTimeout      = 15 * time.Second // TCP + TLS + WebSocket upgrade of one endpoint (a blackholed address must not stall the rotation)
	handshakeTimeout = 15 * time.Second // challenge -> auth/enroll reply

	// maxMessageBytes bounds one inbound hub frame. coder/websocket defaults to 32768, which a large
	// signed command (big compose file / env blob / base64 script) exceeds, dropping the connection.
	maxMessageBytes = 16 << 20
)

// testSenderHook lets a test take hold of the session's sender (to keep the write slot busy). Nil in production.
var testSenderHook func(*sender)

// errStaleIdentity signals that the hub explicitly asked us to re-enroll (Code "reenroll"). Run
// retries once via a FORCED enroll WITHOUT clearing the persisted identity — the stored serverId/seal
// are overwritten only when that enroll succeeds, so a spurious/transient signal cannot destroy a
// good identity.
var errStaleIdentity = errors.New("hub requested re-enroll")

// reenrollCode is the hub's explicit "your identity is gone, enroll fresh" signal (ServerMsg.Code).
// It is the ONLY rejection that triggers a re-enroll retry — see shouldForgetIdentity.
const reenrollCode = "reenroll"

// shouldForgetIdentity decides whether a non-OK handshake reply warrants a re-enroll retry. It returns
// true ONLY when we authenticated with a stored identity, a fresh enroll could actually work (a token
// is set), AND the hub explicitly told us to re-enroll (Code == "reenroll"). It does NOT itself discard
// anything: the caller retries via a forced enroll and overwrites the persisted identity only once that
// enroll succeeds. A generic or transient rejection — a hub restart mid-handshake, a DB hiccup, or a
// signature mismatch against a still-enrolled server — returns false, so the identity is left untouched
// and the agent simply retries auth. Clearing a good identity on such a signal would brick the agent
// for good, because enroll cannot succeed against a server that is already enrolled.
func shouldForgetIdentity(usedAuth bool, token string, resp protocol.ServerMsg) bool {
	return usedAuth && token != "" && resp.Code == reenrollCode
}

// Run dials the hub, authenticates (enroll or reconnect), then streams metrics
// + heartbeats and executes commands until the context is cancelled. onReady (may be nil) is
// invoked once the handshake succeeds (enrolled/auth_ok) so the caller can reset its backoff.
//
// If the hub explicitly asks us to re-enroll (Code "reenroll") and a token is configured, the session
// is retried once immediately via the enroll path — WITHOUT first clearing the stored identity, which
// is overwritten only when the fresh enroll succeeds. So a failed re-enroll leaves the old identity on
// disk for the next auth attempt, and a transient/spurious rejection can never brick a good identity.
func Run(ctx context.Context, cfg config.Config, kp *keys.KeyPair, store *config.Store, onReady func()) error {
	err := runOnce(ctx, cfg, kp, store, onReady, false)
	if errors.Is(err, errStaleIdentity) {
		return runOnce(ctx, cfg, kp, store, onReady, true)
	}
	return err
}

// runOnce runs one hub session. forceEnroll takes the enroll path even when a stored identity exists
// (used for the one-shot re-enroll retry) without touching the persisted identity until enroll succeeds.
func runOnce(ctx context.Context, cfg config.Config, kp *keys.KeyPair, store *config.Store, onReady func(), forceEnroll bool) error {
	plainOK := cfg.Endpoints == nil || cfg.Endpoints.AllowPlain()
	if err := endpoints.CheckURL(endpoints.Endpoint{URL: cfg.HubURL, Pin: cfg.HubPin}, plainOK); err != nil {
		return err
	}
	var onLeaf func([]byte)
	if cfg.HubPin != "" && cfg.CACertPath != "" {
		onLeaf = func(der []byte) { writeCACert(cfg.CACertPath, der) }
	}
	httpc, err := endpoints.HTTPClient(cfg.HubPin, onLeaf)
	if err != nil {
		return err
	}
	// Anything the hub sends (a message, its keepalive ping, a pong to ours, any byte of a frame still arriving) proves the
	// path works; see keepalive.go.
	ka := keepalive
	live := newLiveness()
	sentAt := newLiveness() // when a byte last left the socket (see sender)
	trackConn(httpc, live.touch, sentAt.touch)
	// Owns everything that belongs to THIS connection (the reader, its terminals and log streams, drains, the senders).
	// Cancelled on teardown. Commands keep the process context on purpose: a socket drop must not kill a deploy.
	sessCtx, cancelSess := context.WithCancel(ctx)
	defer cancelSess()
	dialCtx, cancelDial := context.WithTimeout(ctx, dialTimeout)
	conn, _, err := websocket.Dial(dialCtx, cfg.HubURL, &websocket.DialOptions{
		HTTPClient:     httpc,
		OnPingReceived: func(context.Context, []byte) bool { live.touch(); return true },
		OnPongReceived: func(context.Context, []byte) { live.touch() },
	})
	cancelDial()
	if err != nil {
		return err
	}
	conn.SetReadLimit(maxMessageBytes)
	defer conn.Close(websocket.StatusNormalClosure, "bye")

	// Writes from the metrics loop and command handlers must be serialized (see sender): a write that stops making
	// progress closes the socket instead of blocking every sender forever; telemetry is dropped when the slot stays busy.
	snd := newSender(sessCtx, conn, ka, live.fail)
	snd.out = sentAt
	send, sendBestEffort := snd.send, snd.sendBestEffort
	// Replies the socket reader originates go through a bounded ordered queue so the reader never waits for the write slot.
	ob := newOutbox(func(err error) { live.fail(err); _ = conn.CloseNow() }, sentAt.idle)
	go ob.run(sessCtx, send)
	go ob.watch(sessCtx, ka.writeTimeout)
	reply, replyBulk := ob.put, ob.putBulk
	// Handshake reads are bounded: an endpoint that accepts the TCP connection and then says nothing must not hang
	// the rotation (the live reader below is unbounded on purpose).
	readHandshake := func(v any) error {
		hctx, cancel := context.WithTimeout(ctx, handshakeTimeout)
		defer cancel()
		return wsjson.Read(hctx, conn, v)
	}

	var challenge protocol.ServerMsg
	if err := readHandshake(&challenge); err != nil {
		return err
	}
	if challenge.Type != "challenge" {
		return fmt.Errorf("expected challenge, got %q", challenge.Type)
	}
	hubNonce := newHubNonce() // the hub signs it back (hubProof) to prove it holds the pinned hub key

	// The durable command journal is process-level (shared across reconnects) when main.go provides it; a nil
	// one (tests) degrades to a per-connection memory-only registry with the same semantics.
	reg := cfg.Journal
	if reg == nil {
		reg = journal.New("")
	}

	usedAuth := store.ServerID != "" && !forceEnroll
	// A hub-pushed (learned) endpoint is never where the operator's enroll token was meant to go, and it never
	// re-pins the hub key: it can only prove the identity pinned at install.
	learnedEndpoint := cfg.Endpoints != nil && !cfg.IsBootstrap
	if !usedAuth && learnedEndpoint {
		return errors.New("refusing to enroll on a hub-pushed endpoint (the enroll token belongs to the install-time address)")
	}
	if usedAuth {
		if err := send(protocol.Auth{
			Type:         "auth",
			Protocol:     protocol.Version,
			ServerID:     store.ServerID,
			Signature:    kp.SignBase64(challenge.Nonce),
			AgentVersion: cfg.Version, // refresh the hub's stored version on reconnect (e.g. after self-update)
			Features:     agentFeatures(cfg.CatalogOnly),
			HubNonce:     hubNonce,
		}); err != nil {
			return err
		}
	} else {
		pub, err := kp.PublicKeySPKIBase64()
		if err != nil {
			return err
		}
		host, _ := os.Hostname()
		if err := send(protocol.Enroll{
			Type:         "enroll",
			Protocol:     protocol.Version,
			Token:        cfg.Token,
			PublicKey:    pub,
			AgentVersion: cfg.Version,
			Hostname:     host,
			Fingerprint:  host,
			Features:     agentFeatures(cfg.CatalogOnly),
			HubNonce:     hubNonce,
		}); err != nil {
			return err
		}
	}

	var resp protocol.ServerMsg
	if err := readHandshake(&resp); err != nil {
		return err
	}
	var ident hubIdentity
	switch resp.Type {
	case "enrolled", "auth_ok":
		// Is this the hub we enrolled with? A fresh enroll (the operator just handed us a token for THIS address) may
		// pin a new key; every other connection — the install-time endpoint and every hub-pushed one — must present
		// the pinned key, and a hub-pushed endpoint must also prove it holds it.
		// "enrolled" is only a valid answer to an enroll we actually sent: a reply of that type to an auth would
		// otherwise carry its own key, serverId and seal past every check.
		if resp.Type == "enrolled" && usedAuth {
			return errors.New("the hub answered an auth with an enrollment (refusing this endpoint)")
		}
		repin := !learnedEndpoint && (cfg.RepinHubKey || (resp.Type == "enrolled" && !usedAuth))
		var verr error
		ident, verr = verifyHubIdentity(store, resp, challenge.Nonce, hubNonce, repin, learnedEndpoint)
		if verr != nil {
			return verr
		}
		if ident.newlyPin && store.HubKey != "" {
			log.Printf("hub signing key changed; pinned the new one (explicit re-enroll / TUGRA_HUB_REPIN)")
		}
		commitHubIdentity(store, resp, ident)
	}
	// what this hub does that the session may rely on (absent on an older hub)
	trafficIDsCounted := hubCountsTrafficIDs(resp.HubFeatures)
	switch resp.Type {
	case "enrolled":
		store.ServerID = resp.ServerID
		store.Seal = resp.Seal
		_ = store.Save()
	case "auth_ok":
		// already known
	default:
		// Re-enroll only on the hub's explicit "reenroll" signal, and even then WITHOUT clearing the
		// persisted identity here: Run() retries via a forced enroll and the "enrolled" branch above
		// overwrites serverId/seal only on success. A generic/transient rejection keeps the identity and
		// the agent simply retries auth — never a silent self-brick (see shouldForgetIdentity).
		// A hub-pushed (learned) endpoint can never trigger a re-enroll: only the install-time address — where the
		// operator's token was meant to go — may ask for it.
		if (cfg.Endpoints == nil || cfg.IsBootstrap) && shouldForgetIdentity(usedAuth, cfg.Token, resp) {
			return errStaleIdentity
		}
		if usedAuth {
			return fmt.Errorf("authentication rejected: %s (identity kept; will retry)", resp.Message)
		}
		return fmt.Errorf("enrollment rejected: %s", resp.Message)
	}
	if onReady != nil {
		onReady()
	}
	// Half-open detection: ping on a schedule and drop the socket when the hub has been silent for the idle window, so
	// this function returns and Supervise reconnects (an outage that swallows packets raises no error on its own).
	live.touch()
	if testSenderHook != nil {
		testSenderHook(snd)
	}
	watchCtx, cancelWatch := context.WithCancel(ctx)
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		live.watch(watchCtx, conn, ka)
	}()
	// Wait for the watchdog to finish (it aborts the socket itself) before the deferred graceful close below could try a
	// close handshake on a dead socket.
	defer func() {
		cancelWatch()
		<-watchDone
	}()
	// From here this connection is the one journaled commands report on: a command started on an earlier
	// connection emits its command_log/command_result through the registry's sink, which now points at us.
	// Detached on exit so a dead socket is never written to (the journal keeps the result for command_status).
	reg.SetSink(send)
	defer reg.ClearSink()

	// Pin the hub's signing key (TOFU, per connection). Commands/term_start must
	// carry a valid signature from this key or the agent rejects them.
	var hubPub ed25519.PublicKey
	if resp.HubKey != "" {
		if k, err := protocol.ParseHubKey(resp.HubKey); err == nil {
			hubPub = k
		}
	}
	if origin, err := xfer.Origin(cfg.HubURL); err == nil {
		xfer.SetPin(origin, cfg.HubPin) // the signed file-transfer relay verifies the same certificate the socket did
	}
	// Tell the hub which list revision we hold and which endpoint this very session is on (the hub shows "moved / not
	// moved" from it). Additive: a hub without hub_endpoints_v1 ignores the frame.
	switchReq := make(chan struct{}, 1)
	if cfg.Endpoints != nil {
		_ = send(protocol.HubEndpointState{Type: "hub_endpoint_state", Rev: cfg.Endpoints.Rev(), Active: cfg.HubURL, Primary: cfg.Endpoints.Primary().URL, Accepted: true})
	}

	// Fail-closed capability allowlist, seeded from the flags and then made authoritative by the
	// hub's granted set carried in enrolled/auth_ok (nil = an older hub that didn't send it → keep
	// the bootstrap value; an explicit empty [] = deny all). Live-updated via "capabilities" below.
	cs := newCapState(cfg.Capabilities, cfg.CapsBypass)
	if resp.Capabilities != nil {
		cs.set(resp.Capabilities)
	}
	// fs2 (write-capable file ops + container FS): its own fail-closed gate (see fs2.go). The legacy fs_req
	// case below is untouched.
	fs2 := newFs2Gate(cfg, hubPub, cs, replyBulk)
	// coolify_secrets_req (Coolify hub takeover, sealed secrets): typed, signed, capability-gated; never rides the command path.
	coolifySecrets := coolify.NewGate(coolify.Config{
		ServerID: store.ServerID, AgentImage: cfg.AgentImage, HubPub: hubPub, Allows: cs.allows, Send: replyBulk,
		Logf:  func(f string, a ...any) { fmt.Fprintf(os.Stderr, f+"\n", a...) },
		State: defaultCoolifyState,
	})
	// coolify_ssh_req (install the agent on a Coolify-known server): signed, expiring, capability-gated (see coolify_ssh.go).
	cooSSH := newCoolifySSHGate(cfg, hubPub, cs, replyBulk)

	// Send host inventory right after auth, and refresh it periodically so it
	// stays current across server upgrades / kernel patches on long sessions.
	// Collecting runs docker/system commands that can take tens of seconds on a slow host: it must neither delay the socket
	// reader (which answers the hub's pings) nor the heartbeat loop, so it runs on its own goroutine, one at a time.
	var hostInfoBusy atomic.Bool
	sendHostInfo := func() {
		if !hostInfoBusy.CompareAndSwap(false, true) {
			return
		}
		go func() {
			defer hostInfoBusy.Store(false)
			if info, err := hostinfo.CollectContext(sessCtx); err == nil {
				_ = sendBestEffort(protocol.HostInfoMsg{Type: "host_info", Info: info})
			}
		}()
	}
	sendHostInfo()
	hostTicker := time.NewTicker(hostInfoInterval)
	defer hostTicker.Stop()

	// Log-drain forwarder: starts/stops on hub "log_drains" config messages.
	fwd := drains.New(store.ServerID, drains.WithStatusReporter(func(m protocol.DrainStatusMsg) { _ = send(m) }))
	defer fwd.Stop()
	drainCtl := newDrainFrames(hubPub, store.ServerID, cs.allows, fwd)

	// Reader: handle commands + terminal + log-follow sessions from the hub.
	sessions := map[string]*terminal.Session{}
	logStreams := map[string]*logs.Session{}
	// Running commands (by reqId → cancel func) live in the process-level registry, so a signed `command_cancel`
	// can kill one mid-flight — also on a LATER connection than the one it started on (cancelling its context
	// fires exec's Setpgid SIGKILL on the whole process group).
	var sessMu sync.Mutex
	var updating atomic.Bool // single-flight: ignore duplicate agent_update messages once one is in flight
	// Closed when the reader exits (socket gone), so the session returns and reconnects immediately instead of
	// waiting for the next 5s heartbeat write to fail — a hub restart is noticed within milliseconds.
	readerDone := make(chan struct{})
	// Why the reader stopped (a close frame with its code, a reset, a timeout); written before readerDone closes, read after.
	var readerErr error
	go func() {
		defer close(readerDone)
		// On disconnect, tear down every live terminal + log stream (no zombie shells / `docker logs -f`).
		defer func() {
			sessMu.Lock()
			for _, s := range sessions {
				s.Close()
			}
			for _, s := range logStreams {
				s.Close()
			}
			sessMu.Unlock()
		}()
		// runs a verified, capability-checked command (a "command" frame's script, or the script the catalog built for an "op" frame)
		// enter, when given, is asked before it runs: it waits for its turn, or says why it must not run at all
		startCommand := func(reqID, command, capability string, timeoutMs int, durable, sensitive bool, enter func() (func(), error)) {
			go func() {
				if enter != nil {
					leave, err := enter()
					if err != nil {
						_ = reg.Send(protocol.CommandResult{Type: "command_result", ReqID: reqID, ExitCode: 126, Output: "TUGRA_OP_REFUSED " + err.Error()})
						return
					}
					defer leave()
				}
				to := commandTimeout
				if timeoutMs > 0 {
					to = time.Duration(timeoutMs) * time.Millisecond
				}
				// Per-command cancellable context so a `command_cancel` can SIGKILL its process group. The
				// parent is the PROCESS context (not this connection's): a socket drop must not kill a deploy
				// that is half-way through swapping containers — it finishes and reports on the next connection.
				cmdCtx, cancel := context.WithCancel(ctx)
				var userCancelled atomic.Bool // set ONLY by a signed command_cancel (reg.Cancel), never by shutdown
				reg.Track(reqID, func() {
					userCancelled.Store(true)
					cancel()
				})
				defer func() {
					reg.Untrack(reqID)
					cancel()
				}()
				r := exec.RunStreamingEnvSensitive(cmdCtx, command, to, commandEnvFor(cfg, capability), sensitive, func(chunk string) {
					if durable {
						reg.Chunk(reqID, chunk)
					}
					_ = reg.Send(protocol.CommandLog{
						Type:  "command_log",
						ReqID: reqID,
						Chunk: chunk,
					})
				})
				// Agent shutdown (the PROCESS ctx was cancelled: SIGTERM, restart, self-update): the kill was not a
				// user cancel and the outcome is unknowable — journal NO verdict, so the persisted running entry
				// reloads as "interrupted" on the next start, and send nothing (the hub settles it honestly).
				if ctx.Err() != nil {
					return
				}
				// killed = a signed command_cancel reached us — distinct from the command's own timeout (exec's inner
				// deadline leaves cmdCtx intact) and, per the check above, from shutdown.
				killed := userCancelled.Load()
				if durable {
					reg.Finish(reqID, r.ExitCode, killed)
				}
				_ = reg.Send(protocol.CommandResult{
					Type:     "command_result",
					ReqID:    reqID,
					ExitCode: r.ExitCode,
					Output:   r.Output,
				})
			}()
		}
		for {
			var m protocol.ServerMsg
			if err := readJSON(sessCtx, conn, &m, live.touch); err != nil {
				readerErr = err
				return
			}
			switch m.Type {
			case "command":
				if !protocol.ValidReqID(m.ReqID) {
					fmt.Fprintln(os.Stderr, "rejected command: malformed request id")
					continue
				}
				if !protocol.VerifySig(hubPub, protocol.CanonicalCommandFor(m), m.Sig) {
					fmt.Fprintln(os.Stderr, "rejected command: invalid or missing hub signature")
					continue
				}
				if !cs.allows(m.Capability) {
					fmt.Fprintln(os.Stderr, "rejected command: capability not allowed:", m.Capability)
					continue
				}
				// The server's owner takes operations of the catalog only under this capability: said to the hub as the result, before anything runs.
				if slices.Contains(cfg.CatalogOnly, m.Capability) {
					fmt.Fprintln(os.Stderr, "refused command: this server runs only catalog operations under", m.Capability)
					_ = reg.Send(protocol.CommandResult{Type: "command_result", ReqID: m.ReqID, ExitCode: 126, Output: "TUGRA_CATALOG_ONLY " + m.Capability})
					continue
				}
				// Durable (journaled) command: never run the same reqId twice. A still-running duplicate is
				// ignored (its result will arrive), a finished one gets its stored result re-sent, and one that
				// was running when this agent PROCESS last died is reported with the interruption marker.
				if m.Durable {
					switch disp, e := reg.Begin(m.ReqID, m.Command); disp {
					case journal.Running:
						continue
					case journal.Done:
						_ = replyBulk(protocol.CommandResult{Type: "command_result", ReqID: m.ReqID, ExitCode: e.ExitCode, Output: e.Output})
						continue
					case journal.Interrupted:
						_ = replyBulk(protocol.CommandResult{Type: "command_result", ReqID: m.ReqID, ExitCode: -1, Output: e.Output + "\n" + interruptedMarker})
						continue
					}
				}
				startCommand(m.ReqID, m.Command, m.Capability, m.TimeoutMs, m.Durable, m.Sensitive, nil)
			case "op":
				// Protocol v3: an operation of the closed catalog. The hub signed the name and the exact arguments; the script is built here.
				if !protocol.ValidReqID(m.ReqID) || !protocol.ValidOpName(m.Op) {
					fmt.Fprintln(os.Stderr, "rejected op: malformed request id or operation name")
					continue
				}
				if !protocol.VerifySig(hubPub, protocol.CanonicalOp(m.ReqID, m.Op, m.Args, m.TimeoutMs, m.Capability), m.Sig) {
					fmt.Fprintln(os.Stderr, "rejected op: invalid or missing hub signature")
					continue
				}
				if !cs.allows(m.Capability) {
					fmt.Fprintln(os.Stderr, "rejected op: capability not allowed:", m.Capability)
					continue
				}
				if m.Op == probe.Op {
					// Not a script: a request to a public address, made here under the rules of the package and nothing else.
					if m.Capability != probe.Capability {
						fmt.Fprintln(os.Stderr, "rejected op:", m.Op, "runs only under the capability", probe.Capability)
						continue
					}
					go func(reqID, args string) {
						r := protocol.CommandResult{Type: "command_result", ReqID: reqID}
						if out, err := probe.Run(ctx, args); err != nil {
							r.ExitCode, r.Output = 126, "TUGRA_OP_REFUSED "+err.Error()
						} else {
							r.Output = out
						}
						_ = reg.Send(r)
					}(m.ReqID, m.Args)
					continue
				}
				if need := opcatalog.RequiredCapability(m.Op); need != "" && need != m.Capability {
					fmt.Fprintln(os.Stderr, "rejected op:", m.Op, "runs only under the capability", need)
					continue
				}
				script, err := opcatalog.Build(m.Op, m.Args)
				if err != nil {
					// refused before anything runs, and said to the hub as the result of that request
					_ = reg.Send(protocol.CommandResult{Type: "command_result", ReqID: m.ReqID, ExitCode: 126, Output: "TUGRA_OP_REFUSED " + err.Error()})
					continue
				}
				if m.Op == "test.start" {
					testrun.Watch()
				}
				startCommand(m.ReqID, script, m.Capability, m.TimeoutMs, false, false, testrun.Turn(m.Op, m.Args))
			case "command_cancel":
				// Kill a running command's process group. Verified by the hub signature over the reqId; the
				// command was already capability-gated when it started, so cancelling needs no extra grant.
				if !protocol.ValidReqID(m.ReqID) || !protocol.VerifySig(hubPub, protocol.CanonicalCommandCancel(m.ReqID), m.Sig) {
					fmt.Fprintln(os.Stderr, "rejected command_cancel: invalid or missing hub signature")
					continue
				}
				reg.Cancel(m.ReqID)
			case "command_status":
				// Read-only journal lookup (cmd_journal_v1). Verified by the hub signature over the reqId; nothing is
				// executed in response, so no capability check is needed. Answers on THIS connection.
				if !protocol.ValidReqID(m.ReqID) || !protocol.VerifySig(hubPub, protocol.CanonicalCommandStatus(m.ReqID), m.Sig) {
					fmt.Fprintln(os.Stderr, "rejected command_status: invalid or missing hub signature")
					continue
				}
				// Admission: past outboxAdmit waiting replies, answer "busy" (the hub retries it; it is never read as an
				// unknown outcome) instead of letting a burst of lookups fill the queue.
				// The admitted lookup holds a reservation for its reply through the write, so that reply can never be dropped.
				if !ob.reserve() {
					_ = reply(protocol.CommandState{Type: "command_state", ReqID: m.ReqID, State: "busy"})
					continue
				}
				e, disp := reg.Status(m.ReqID)
				st := protocol.CommandState{Type: "command_state", ReqID: m.ReqID, State: disp.String(), StartedAt: e.StartedAt}
				switch disp {
				case journal.Done:
					st.ExitCode, st.Output, st.Killed, st.FinishedAt = e.ExitCode, e.Output, e.Killed, e.FinishedAt
				case journal.Running:
					st.Output = e.Output
				case journal.Interrupted:
					st.Output = e.Output
				}
				ob.putReserved(st)
			case "term_start":
				if !protocol.VerifySig(hubPub, protocol.CanonicalTermStart(m.SessionID, m.Target, m.Cols, m.Rows, m.Capability), m.Sig) {
					fmt.Fprintln(os.Stderr, "rejected term_start: invalid or missing hub signature")
					continue
				}
				if !cs.allows(m.Capability) {
					fmt.Fprintln(os.Stderr, "rejected term_start: capability not allowed:", m.Capability)
					continue
				}
				sid := m.SessionID
				// Start and publish under the lock: the exit callback takes it before deleting, so a shell that exits
				// instantly cannot be inserted after its own callback already ran.
				sessMu.Lock()
				sess, err := terminal.Start(m.Target, m.Cols, m.Rows,
					func(b []byte) {
						_ = send(protocol.TermOutput{
							Type:      "term_output",
							SessionID: sid,
							Data:      base64.StdEncoding.EncodeToString(b),
						})
					},
					func(code int) {
						sessMu.Lock()
						delete(sessions, sid)
						sessMu.Unlock()
						_ = send(protocol.TermExit{Type: "term_exit", SessionID: sid, ExitCode: code})
					},
				)
				if err == nil {
					sessions[sid] = sess
				}
				sessMu.Unlock()
				if err != nil {
					_ = reply(protocol.TermExit{Type: "term_exit", SessionID: sid, ExitCode: -1})
					continue
				}
			case "term_input":
				sessMu.Lock()
				sess := sessions[m.SessionID]
				sessMu.Unlock()
				if sess != nil {
					if data, err := base64.StdEncoding.DecodeString(m.Data); err == nil {
						// Queued, never written here: a shell that stops reading stdin must not stall this reader (it
						// also answers the hub's pings). A full queue ends that one session, clearly.
						if err := sess.Input(data); errors.Is(err, terminal.ErrInputQueueFull) {
							fmt.Fprintf(os.Stderr, "terminal session %s: %v; closing it\n", m.SessionID, err)
							sess.Close()
						}
					}
				}
			case "term_resize":
				sessMu.Lock()
				sess := sessions[m.SessionID]
				sessMu.Unlock()
				if sess != nil {
					_ = sess.Resize(m.Cols, m.Rows)
				}
			case "term_close":
				sessMu.Lock()
				sess := sessions[m.SessionID]
				sessMu.Unlock()
				if sess != nil {
					sess.Close()
				}
			case "log_start":
				// Same fail-closed order as term_start: verify the hub signature, then the capability.
				if !protocol.VerifySig(hubPub, protocol.CanonicalLogStart(m.StreamID, m.Target, m.Tail, m.Follow, m.Since, m.Search, m.Capability), m.Sig) {
					fmt.Fprintln(os.Stderr, "rejected log_start: invalid or missing hub signature")
					continue
				}
				if !cs.allows(m.Capability) {
					fmt.Fprintln(os.Stderr, "rejected log_start: capability not allowed:", m.Capability)
					continue
				}
				sid := m.StreamID
				sessMu.Lock() // same publication rule as term_start
				stream, err := logs.Start(m.Target, m.Tail, m.Since, m.Follow, m.Search, m.Service,
					func(line string) {
						_ = send(protocol.LogChunk{Type: "log_chunk", StreamID: sid, Chunk: line})
					},
					func(code int) {
						sessMu.Lock()
						delete(logStreams, sid)
						sessMu.Unlock()
						_ = send(protocol.LogExit{Type: "log_exit", StreamID: sid, ExitCode: code})
					},
				)
				if err == nil {
					logStreams[sid] = stream
				}
				sessMu.Unlock()
				if err != nil {
					_ = reply(protocol.LogExit{Type: "log_exit", StreamID: sid, ExitCode: -1})
					continue
				}
			case "log_stop":
				sessMu.Lock()
				stream := logStreams[m.StreamID]
				sessMu.Unlock()
				if stream != nil {
					stream.Close()
				}
			case "log_drains_v2":
				drainCtl.handleV2(sessCtx, m)
			case "log_drains":
				drainCtl.handleLegacy(sessCtx, m)
			case "capabilities":
				// Hub pushed an updated granted set → refresh the fail-closed allowlist live.
				cs.set(m.Capabilities)
				drainCtl.capabilitiesChanged(sessCtx) // `logs` revoked → stop every v2 drain sink
			case "agent_update":
				// Same fail-closed order as command: verify the hub signature, then the capability.
				if !protocol.VerifySig(hubPub, protocol.CanonicalAgentUpdate(m.ReqID, m.TargetVersion, m.Image, m.Sha256, m.Capability), m.Sig) {
					fmt.Fprintln(os.Stderr, "rejected agent_update: invalid or missing hub signature")
					continue
				}
				if !cs.allows(m.Capability) {
					fmt.Fprintln(os.Stderr, "rejected agent_update: capability not allowed:", m.Capability)
					continue
				}
				apply, noop := selfupdate.ShouldApply(cfg.Version, m.TargetVersion)
				if noop {
					_ = reply(protocol.AgentUpdateResult{Type: "agent_update_result", ReqID: m.ReqID, TargetVersion: m.TargetVersion, OK: true, Phase: "noop"})
					continue
				}
				if !apply {
					_ = reply(protocol.AgentUpdateResult{Type: "agent_update_result", ReqID: m.ReqID, TargetVersion: m.TargetVersion, OK: false, Phase: "noop", Error: "target not newer than current"})
					continue
				}
				if !updating.CompareAndSwap(false, true) {
					continue // an update is already in flight
				}
				go func(reqID, targetVersion, image, sha256 string) {
					handedOff := false
					selfupdate.Apply(ctx, bootstrapURL(cfg), bootstrapPin(cfg), image, sha256, func(ok bool, phase, errMsg string) {
						if ok && phase == "applying" {
							handedOff = true // helper launched; we'll be recreated shortly
						}
						if !ok {
							fmt.Fprintln(os.Stderr, selfupdate.FailureLine(targetVersion, phase, errMsg)) // in `docker logs`, not only at the hub
						}
						_ = send(protocol.AgentUpdateResult{
							Type: "agent_update_result", ReqID: reqID, TargetVersion: targetVersion, OK: ok, Phase: phase, Error: errMsg,
						})
					})
					if !handedOff {
						updating.Store(false) // failed before handoff → allow a future retry
					}
				}(m.ReqID, m.TargetVersion, m.Image, m.Sha256)
			case "fs_req":
				// Same fail-closed order as command: verify the hub signature, then the capability.
				if !protocol.VerifySig(hubPub, protocol.CanonicalFs(m.ReqID, m.Op, m.Volume, m.Path, m.Capability), m.Sig) {
					fmt.Fprintln(os.Stderr, "rejected fs_req: invalid or missing hub signature")
					continue
				}
				if !cs.allows(m.Capability) {
					fmt.Fprintln(os.Stderr, "rejected fs_req: capability not allowed:", m.Capability)
					continue
				}
				go func(reqID, op, volume, path string) {
					// Fail closed: with no locally-configured agent image there is no helper to launch.
					if cfg.AgentImage == "" {
						_ = send(protocol.FsResult{Type: "fs_result", ReqID: reqID, OK: false, Error: "file operations are not configured on this agent"})
						return
					}
					c, cancel := context.WithTimeout(ctx, fsOpTimeout)
					defer cancel()
					entries, truncated, err := fsd.Launch(c, cfg.AgentImage, volume, op, path)
					if err != nil {
						_ = send(protocol.FsResult{Type: "fs_result", ReqID: reqID, OK: false, Error: err.Error()})
						return
					}
					_ = send(protocol.FsResult{Type: "fs_result", ReqID: reqID, OK: true, Entries: entries, Truncated: truncated})
				}(m.ReqID, m.Op, m.Volume, m.Path)
			case "fs2_req":
				fs2.handle(ctx, m)
			case "coolify_secrets_req":
				coolifySecrets.Handle(ctx, m)
			case "coolify_ssh_req":
				cooSSH.handle(ctx, m)
			case "hub_endpoints":
				handleHubEndpoints(sessCtx, cfg, store, hubPub, ident.proofOK, m, reply, ob.putAck, func() bool { return sentAt.idle() < ka.writeTimeout }, ka.writeTimeout/4, switchReq)
			}
		}
	}()

	// Leaving: end the connection and wait for the reader before returning (and so before any redial), so a handler it is
	// still running cannot touch the shared identity or session state while the next connection authenticates. The wait is
	// bounded: an inline handler that ignores cancellation must not keep the agent from reconnecting forever.
	defer func() {
		if live.deadErr() == nil {
			if err := ob.drain(2 * time.Second); err != nil {
				log.Printf("hub session ending with replies unsent: %v", err)
			}
		}
		cancelSess()
		if live.deadErr() != nil {
			_ = conn.CloseNow() // the peer cannot answer a close handshake
		} else {
			_ = conn.Close(websocket.StatusNormalClosure, "bye")
		}
		select {
		case <-ob.done:
		case <-time.After(2 * time.Second):
		}
		select {
		case <-readerDone:
		case <-time.After(readerJoinTimeout):
			log.Printf("hub session reader still busy %s after the connection closed; reconnecting anyway", readerJoinTimeout)
		}
	}()

	// Per-container `docker stats` runs on its OWN goroutine. Collection can block for up to
	// statsTimeout on a slow/hung docker daemon, and it must never stall the host-metric/heartbeat
	// cadence below (a stalled heartbeat makes the server look stale). send() is mutex-guarded so
	// concurrent writes are safe; a failed send here is ignored — it's best-effort telemetry, and
	// the heartbeat loop is what detects a dead connection and tears it down. loopCtx (cancelled on
	// Run's return) stops this goroutine so it can't outlive the connection.
	loopCtx, cancelLoops := context.WithCancel(ctx)
	defer cancelLoops()
	go func() {
		csTicker := time.NewTicker(containerStatsInterval)
		defer csTicker.Stop()
		csColl := dockerstats.NewCollector() // owned solely by this goroutine → rate-delta state has no races
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-csTicker.C:
				if samples, err := csColl.Sample(loopCtx); err == nil && len(samples) > 0 {
					_ = sendBestEffort(protocol.ContainerMetrics{Type: "container_metrics", Ts: time.Now().UnixMilli(), Samples: samples})
				}
			}
		}
	}()

	// Visitor-traffic summaries get their OWN goroutine and ticker: tailing + aggregating the access log
	// must never run on the 5s heartbeat loop below. The collector is per-connection (dies with loopCtx) and
	// starts at the end of an existing log; the windows it closes wait in the process-wide trafficOutbox, so one
	// that could not be sent survives a reconnect (see trafficPending for when it is sent again or dropped).
	go func() {
		tc := traffic.NewCollector()
		defer tc.Close()
		pending := trafficOutbox
		tTicker := time.NewTicker(trafficInterval)
		defer tTicker.Stop()
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-tTicker.C:
				tc.IngestNew()
				// Counts are additive: a window that finds the write slot busy is kept (bounded) and sent with the next
				// ones, never lost. Metrics snapshots and heartbeats, by contrast, may simply be skipped.
				if w := tc.Flush(); w != nil {
					if trafficIDsCounted {
						w.WindowID = nextTrafficWindowID()
					}
					pending.add(w)
				}
				pending.flush(sendBestEffort, trafficIDsCounted)
			}
		}
	}()

	ticker := time.NewTicker(metricsInterval)
	defer ticker.Stop()
	coll := metrics.NewCollector()
	// On a fallback endpoint, keep checking whether the primary answers again and go back to it.
	var primaryTick <-chan time.Time
	if cfg.IsFallback && cfg.ProbePrimary != nil {
		pt := time.NewTicker(primaryProbeInterval)
		defer pt.Stop()
		primaryTick = pt.C
	}
	// A write that finds the socket already closed is a consequence: the reader knows why it went down.
	sendFailed := func(err error) error {
		if errors.Is(err, net.ErrClosed) {
			select {
			case <-readerDone:
				return live.ended(readerErr)
			case <-time.After(endWait):
			}
		}
		return live.cause(err)
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-switchReq:
			return errEndpointSwitch
		case <-primaryTick:
			// Only between jobs: leaving the socket kills non-durable commands, terminals and log streams.
			sessMu.Lock()
			busy := len(sessions)+len(logStreams) > 0
			sessMu.Unlock()
			if !busy && reg.Running() == 0 && cfg.ProbePrimary(ctx) {
				return errPrimaryBack
			}
		case <-watchDone:
			if err := live.deadErr(); err != nil {
				return err
			}
			return ctx.Err()
		case <-readerDone:
			return live.ended(readerErr)
		case <-hostTicker.C:
			sendHostInfo()
		case <-ticker.C:
			if sample, err := coll.Sample(); err == nil {
				// A busy write slot (a big result is draining) just skips this beat: liveness is the watchdog's job, and
				// a stalled socket is closed by the sender itself.
				if err := sendBestEffort(protocol.Metrics{Type: "metrics", Sample: sample}); err != nil && !errors.Is(err, errSlotBusy) {
					return sendFailed(err)
				}
			}
			if err := sendBestEffort(protocol.Heartbeat{Type: "heartbeat", Ts: time.Now().UnixMilli()}); err != nil && !errors.Is(err, errSlotBusy) {
				return sendFailed(err)
			}
		}
	}
}

// interruptedMarker is appended to the re-sent result of a durable command that was running when the agent
// process itself died (its real outcome is unknown; the hub treats it like a hub-restart interruption).
const interruptedMarker = "TUGRA_INTERRUPTED: the agent restarted while this command was running; its result is unknown"

// commandEnv returns the extra environment for a hub command. ONLY `backup`-capability commands receive
// TUGRA_HUB_ORIGIN, and the origin is derived from the agent's OWN configured hub URL (never from the hub's
// message), so the hub cannot aim an agent at another host and a deploy/compose command (user YAML) never sees it.
func commandEnv(hubURL, capability string) []string {
	if capability != "backup" {
		return nil
	}
	origin, err := xfer.Origin(hubURL)
	if err != nil {
		return nil
	}
	return []string{"TUGRA_HUB_ORIGIN=" + origin}
}

// allowsCapability reports whether the allowlist permits a capability. FAIL-CLOSED: an empty
// allowlist denies everything (deny-by-default). The bypass escape hatch lives in capState.
func allowsCapability(allowed []string, capability string) bool {
	for _, c := range allowed {
		if c == capability {
			return true
		}
	}
	return false
}

// defaultCoolifyState is the replay cache, single-flight flag and rate window of the sealed-secrets gate. Process level on purpose: a
// frame captured before a reconnect must not replay on the next socket.
var defaultCoolifyState = coolify.NewState()

// capState holds the agent's live fail-closed capability allowlist. The hub is authoritative and
// pushes updates (in enrolled/auth_ok and the "capabilities" message). Reads happen on the reader
// goroutine while command handlers run on their own goroutines, so access is mutex-guarded.
type capState struct {
	mu     sync.RWMutex
	caps   []string
	bypass bool
}

func newCapState(caps []string, bypass bool) *capState {
	return &capState{caps: caps, bypass: bypass}
}

func (c *capState) set(caps []string) {
	c.mu.Lock()
	c.caps = caps
	c.mu.Unlock()
}

func (c *capState) allows(capability string) bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.bypass {
		return true // explicit --caps=all / TUGRA_CAPS=all operator escape
	}
	return allowsCapability(c.caps, capability)
}

// agentFeatures is what this agent advertises in its handshake: the protocol features, "op:<name>" for each catalog operation it can build,
// and "catalog_only:<capability>" where the server refuses signed scripts (ahead of the operations: a hub reads a bounded list).
func agentFeatures(catalogOnly []string) []string {
	out := append([]string{}, protocol.Features...)
	for _, c := range catalogOnly {
		out = append(out, protocol.FeatureCatalogOnlyPrefix+c)
	}
	for _, op := range opcatalog.Ops {
		out = append(out, "op:"+op)
	}
	out = append(out, "op:"+probe.Op)
	// the versions of the hub-made scripts the catalog carries, in a stable order
	vers := opcatalog.TemplateVersions()
	names := make([]string, 0, len(vers))
	for name := range vers {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		out = append(out, "opv:"+name+":"+vers[name])
	}
	return out
}
