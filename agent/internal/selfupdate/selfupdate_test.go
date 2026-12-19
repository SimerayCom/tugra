package selfupdate

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestValidateImageRef(t *testing.T) {
	good := []string{"ghcr.io/simeraycom/tugra-agent:0.2.0", "registry.internal:5000/agent:1.0.0", "a/b@sha256:abc"}
	for _, g := range good {
		if err := ValidateImageRef(g); err != nil {
			t.Errorf("ValidateImageRef(%q) = %v, want nil", g, err)
		}
	}
	bad := []string{"", "img; rm -rf /", "img $(whoami)", "img\nrun", "img`x`", "img&&x"}
	for _, b := range bad {
		if err := ValidateImageRef(b); err == nil {
			t.Errorf("ValidateImageRef(%q) = nil, want error", b)
		}
	}
}

func TestValidateSha256(t *testing.T) {
	if err := ValidateSha256(strings.Repeat("a", 64)); err != nil {
		t.Errorf("valid 64-hex rejected: %v", err)
	}
	for _, b := range []string{"", "abc", strings.Repeat("a", 63), strings.Repeat("A", 64), strings.Repeat("g", 64), "sha256:" + strings.Repeat("a", 64)} {
		if err := ValidateSha256(b); err == nil {
			t.Errorf("ValidateSha256(%q) = nil, want error", b)
		}
	}
}

func TestShouldApply(t *testing.T) {
	cases := []struct {
		self, target        string
		wantApply, wantNoop bool
	}{
		{"0.1.0", "0.2.0", true, false},      // older → apply
		{"0.2.0", "0.2.0", false, true},      // exact-equal → noop
		{"0.3.0", "0.2.0", false, false},     // newer → refuse downgrade
		{"1.0.0", "2.0.0", true, false},      // major bump → apply
		{"0.3.0-rc.2", "0.3.0", true, false}, // prerelease → GA is a REAL upgrade (not a noop)
		{"garbage", "0.2.0", true, false},    // unparseable → fail-open apply
		{"0.2.0", "weird", true, false},      // unparseable target → fail-open apply
	}
	for _, c := range cases {
		apply, noop := ShouldApply(c.self, c.target)
		if apply != c.wantApply || noop != c.wantNoop {
			t.Errorf("ShouldApply(%q,%q) = (apply=%v,noop=%v), want (apply=%v,noop=%v)", c.self, c.target, apply, noop, c.wantApply, c.wantNoop)
		}
	}
}

func TestBuildRecreateInvocation(t *testing.T) {
	argv, script, err := BuildRecreateInvocation(RecreateSpec{
		SelfName:    "tugra-agent",
		DataVolume:  "tugra-agent-data",
		HubURL:      "wss://hub.example.com/agent",
		NewImageRef: "ghcr.io/simeraycom/tugra-agent:0.2.0@sha256:abc",
		OldImageRef: "ghcr.io/simeraycom/tugra-agent:0.1.0",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	// The detached helper is the NEW image run with an sh entrypoint; dynamic values are -e argv (no shell
	// on the agent side). Assert the full argv byte-for-byte.
	want := []string{
		"docker", "run", "-d", "--rm", "--entrypoint", "/bin/sh",
		"-v", "/var/run/docker.sock:/var/run/docker.sock",
		"-e", "SELF=tugra-agent",
		"-e", "DATA_VOL=tugra-agent-data",
		"-e", "HUB=wss://hub.example.com/agent",
		"-e", "NEW_IMAGE=ghcr.io/simeraycom/tugra-agent:0.2.0@sha256:abc",
		"-e", "OLD_IMAGE=ghcr.io/simeraycom/tugra-agent:0.1.0",
		"ghcr.io/simeraycom/tugra-agent:0.2.0@sha256:abc", "-c", script,
	}
	if len(argv) != len(want) {
		t.Fatalf("argv len = %d, want %d\n got: %#v", len(argv), len(want), argv)
	}
	for i := range want {
		if argv[i] != want[i] {
			t.Fatalf("argv[%d] = %q, want %q", i, argv[i], want[i])
		}
	}

	// The inner script must reference values ONLY via quoted env vars (no interpolation), never carry the
	// single-use token, health-gate the new container, and fall back to the OLD image so the host is never
	// left agentless.
	for _, must := range []string{
		`-e TUGRA_HUB="$HUB" -e TUGRA_AGENT_IMAGE="$NEW_IMAGE" "$NEW_IMAGE"`,
		`-e TUGRA_HUB="$HUB" -e TUGRA_AGENT_IMAGE="$OLD_IMAGE" "$OLD_IMAGE"`,
		`-v /etc/tugra:/etc/tugra`,
		`{{.State.Running}}`, // health gate: exit-0 of `docker run -d` is not "healthy"
		`{{.RestartCount}}`,
	} {
		if !strings.Contains(script, must) {
			t.Errorf("inner script missing %q\n---\n%s", must, script)
		}
	}
	// A rm -f must precede BOTH runs so a leftover container never blocks the fallback on a name conflict.
	if strings.Count(script, `docker rm -f "$SELF"`) < 2 {
		t.Errorf("expected a `docker rm -f \"$SELF\"` before both the new and fallback runs\n---\n%s", script)
	}
	if strings.Contains(script, "TUGRA_TOKEN") {
		t.Error("inner script must NOT carry TUGRA_TOKEN (recreated agent re-auths via the volume identity)")
	}
}

func TestBuildRecreateInvocationReAttachesNetworks(t *testing.T) {
	// Single compose network: applied at create time via --network, no connect loop.
	argv, script, err := BuildRecreateInvocation(RecreateSpec{
		SelfName: "tugra-agent", DataVolume: "tugra-agent-data", HubURL: "ws://hub-api:3000/agent",
		NewImageRef: "img@sha256:abc", OldImageRef: "old", Networks: []string{"tugra_default"},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(script, `docker run -d --name "$SELF" --restart unless-stopped --network "$NET" -v`) {
		t.Errorf("recreate run must carry --network \"$NET\"\n---\n%s", script)
	}
	if !argvHas(argv, "-e", "NET=tugra_default") {
		t.Errorf("argv must pass -e NET=tugra_default, got %#v", argv)
	}
	if argvHasKey(argv, "EXTRA_NETS=") || strings.Contains(script, "EXTRA_NETS") {
		t.Errorf("a single network must NOT emit EXTRA_NETS\n---\n%s\n%#v", script, argv)
	}

	// Multiple networks: first via --network, the rest connected after each run.
	argv2, script2, err := BuildRecreateInvocation(RecreateSpec{
		SelfName: "tugra-agent", DataVolume: "tugra-agent-data", HubURL: "ws://hub-api:3000/agent",
		NewImageRef: "img@sha256:abc", OldImageRef: "old", Networks: []string{"tugra_default", "extra_net"},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !argvHas(argv2, "-e", "NET=tugra_default") || !argvHas(argv2, "-e", "EXTRA_NETS=extra_net") {
		t.Errorf("argv must pass NET + EXTRA_NETS, got %#v", argv2)
	}
	if !strings.Contains(script2, `for n in $EXTRA_NETS; do docker network connect "$n" "$SELF"`) {
		t.Errorf("multi-network recreate must connect the extras\n---\n%s", script2)
	}
	// The extras must be connected after BOTH the new-image run and the old-image fallback.
	if strings.Count(script2, "docker network connect") < 2 {
		t.Errorf("extras must be connected after both the new and fallback runs\n---\n%s", script2)
	}
}

func TestBuildRecreateInvocationDropsUnsafeNetwork(t *testing.T) {
	// A network name that fails the charset check is DROPPED, never injected into the docker command.
	argv, script, err := BuildRecreateInvocation(RecreateSpec{
		SelfName: "tugra-agent", DataVolume: "tugra-agent-data", HubURL: "ws://h",
		NewImageRef: "img@sha256:abc", OldImageRef: "old", Networks: []string{"tugra_default", "bad;rm -rf /"},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, s := range append([]string{script}, argv...) {
		if strings.Contains(s, "bad;rm") || strings.Contains(s, "rm -rf") {
			t.Fatalf("unsafe network name leaked into the invocation: %q", s)
		}
	}
	// The valid one still survives as the primary; the dropped one leaves no EXTRA_NETS.
	if !argvHas(argv, "-e", "NET=tugra_default") || argvHasKey(argv, "EXTRA_NETS=") {
		t.Errorf("expected only the valid network as primary, got %#v", argv)
	}
}

func TestBuildRecreateInvocationNoNetworksIsHistorical(t *testing.T) {
	// No networks → the recreate carries NO --network (historical bridge behaviour), so a remote agent on a
	// public hub URL is unaffected.
	_, script, err := BuildRecreateInvocation(RecreateSpec{
		SelfName: "tugra-agent", DataVolume: "tugra-agent-data", HubURL: "wss://hub.example.com/agent",
		NewImageRef: "img@sha256:abc", OldImageRef: "old",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if strings.Contains(script, "--network") {
		t.Errorf("no-networks recreate must not carry --network\n---\n%s", script)
	}
}

func TestOrderNetworks(t *testing.T) {
	got := orderNetworks([]string{"bridge", "tugra_default", "tugra_default", "", "tugra-panel"})
	want := []string{"tugra_default", "tugra-panel", "bridge"} // user-defined first (deduped), bridge last
	if len(got) != len(want) {
		t.Fatalf("orderNetworks = %#v, want %#v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("orderNetworks[%d] = %q, want %q (full %#v)", i, got[i], want[i], got)
		}
	}
	if n := orderNetworks([]string{"bridge"}); len(n) != 1 || n[0] != "bridge" {
		t.Errorf("a bridge-only agent must stay [bridge], got %#v", n)
	}
}

func argvHas(argv []string, flag, val string) bool {
	for i := 0; i+1 < len(argv); i++ {
		if argv[i] == flag && argv[i+1] == val {
			return true
		}
	}
	return false
}

func argvHasKey(argv []string, prefix string) bool {
	for _, a := range argv {
		if strings.HasPrefix(a, prefix) {
			return true
		}
	}
	return false
}

func TestBuildRecreateInvocationRejectsBadInput(t *testing.T) {
	base := RecreateSpec{SelfName: "tugra-agent", DataVolume: "tugra-agent-data", HubURL: "ws://h", NewImageRef: "img@sha256:x", OldImageRef: "old"}
	bad := []RecreateSpec{
		func() RecreateSpec { s := base; s.SelfName = "bad;name"; return s }(),
		func() RecreateSpec { s := base; s.DataVolume = "vol name"; return s }(),
		func() RecreateSpec { s := base; s.OldImageRef = ""; return s }(), // no fallback → refuse
		func() RecreateSpec { s := base; s.HubURL = ""; return s }(),
	}
	for i, s := range bad {
		if _, _, err := BuildRecreateInvocation(s); err == nil {
			t.Errorf("case %d: expected error for %#v", i, s)
		}
	}
}

// An IP-mode agent (wss://<ip>/agent + a leaf pin) must come back with its pin; a pin-less agent's helper stays
// byte-identical to before.
func TestBuildRecreateInvocationCarriesHubPin(t *testing.T) {
	base := RecreateSpec{SelfName: "tugra-agent", DataVolume: "tugra-agent-data", HubURL: "wss://203.0.113.7/agent", NewImageRef: "img@sha256:abc", OldImageRef: "old"}
	plainArgv, plainScript, err := BuildRecreateInvocation(base)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(plainScript, "HUB_PIN") || argvHasKey(plainArgv, "HUB_PIN=") {
		t.Fatalf("no pin must add nothing\n%s", plainScript)
	}
	pinned := base
	pinned.HubPin = "sha256:" + strings.Repeat("ab", 32)
	argv, script, err := BuildRecreateInvocation(pinned)
	if err != nil {
		t.Fatal(err)
	}
	if !argvHas(argv, "-e", "HUB_PIN="+pinned.HubPin) {
		t.Fatalf("argv must pass the pin: %#v", argv)
	}
	if strings.Count(script, `-e TUGRA_HUB_PIN="$HUB_PIN"`) != 2 {
		t.Fatalf("both the new and the fallback run must carry the pin\n%s", script)
	}
}

// After a healthy recreate the helper removes this agent's older images that no container uses, keeping the new
// one and the old one (the next update can still fall back to it). Run against a fake docker on PATH.
func TestRecreateRemovesUnusedOlderAgentImages(t *testing.T) {
	_, script, err := BuildRecreateInvocation(RecreateSpec{
		SelfName: "tugra-agent", DataVolume: "tugra-agent-data", HubURL: "wss://hub.example.com/agent",
		NewImageRef: "ghcr.io/simeraycom/tugra-agent:0.2.0@sha256:abc", OldImageRef: "ghcr.io/simeraycom/tugra-agent:0.1.0@sha256:def",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	dir := t.TempDir()
	logf := filepath.Join(dir, "log")
	fake := `#!/bin/sh
echo "$*" >> "` + logf + `"
case "$1 $2" in
  "inspect -f") case "$3" in *Running*) echo true ;; *RestartCount*) echo 0 ;; esac ;;
  "image inspect") case "$5" in *0.2.0*) echo sha256:new ;; *0.1.0*) echo sha256:old ;; esac ;;
  "images -q") [ "$4" = "ghcr.io/simeraycom/tugra-agent" ] && printf 'sha256:new\nsha256:old\nsha256:older\nsha256:pinned\n' ;;
  "rmi sha256:pinned") exit 1 ;;
esac
exit 0
`
	for name, body := range map[string]string{"docker": fake, "sleep": "#!/bin/sh\nexit 0\n"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	cmd := exec.Command("/bin/sh", "-c", script)
	cmd.Env = append(os.Environ(), "PATH="+dir+":/usr/bin:/bin", "SELF=tugra-agent", "DATA_VOL=tugra-agent-data", "HUB=wss://hub.example.com/agent",
		"NEW_IMAGE=ghcr.io/simeraycom/tugra-agent:0.2.0@sha256:abc", "OLD_IMAGE=ghcr.io/simeraycom/tugra-agent:0.1.0@sha256:def")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("script failed: %v\n%s", err, out)
	}
	b, _ := os.ReadFile(logf)
	log := string(b)
	for _, must := range []string{"rmi sha256:older", "rmi sha256:pinned"} {
		if !strings.Contains(log, must) {
			t.Errorf("expected %q\n---\n%s", must, log)
		}
	}
	for _, never := range []string{"rmi sha256:new", "rmi sha256:old\n", "rmi -f"} {
		if strings.Contains(log, never) {
			t.Errorf("must not run %q\n---\n%s", never, log)
		}
	}
	if strings.Contains(log, "OLD_IMAGE") || strings.Count(log, "run -d") != 1 {
		t.Errorf("a healthy recreate must not fall back to the old image\n---\n%s", log)
	}
}

// A single-box agent is a compose service: its compose labels must survive the recreate, nothing else's.
func TestBuildRecreateInvocationKeepsComposeLabels(t *testing.T) {
	base := RecreateSpec{SelfName: "tugra-agent-1", DataVolume: "tugra_tugra-agent-data", HubURL: "ws://hub-api:3000/agent", NewImageRef: "img@sha256:new", OldImageRef: "img:old"}
	plainArgv, plainScript, err := BuildRecreateInvocation(base)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(plainScript, "--label") {
		t.Fatalf("no labels expected: %s", plainScript)
	}
	with := base
	with.ComposeLabels = []string{"com.docker.compose.service=agent", "com.docker.compose.project=tugra", "other.label=x", "com.docker.compose.bad=a\nb", ""}
	argv, script, err := BuildRecreateInvocation(with)
	if err != nil {
		t.Fatal(err)
	}
	// both the new-image run and the fallback to the old image carry them
	if got := strings.Count(script, `--label "$CL0" --label "$CL1"`); got != 2 {
		t.Fatalf("labels on %d runs, want 2:\n%s", got, script)
	}
	joined := strings.Join(argv, "\x00")
	for _, want := range []string{"CL0=com.docker.compose.project=tugra", "CL1=com.docker.compose.service=agent"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %q in %v", want, argv)
		}
	}
	if strings.Contains(joined, "CL2=") || strings.Contains(joined, "other.label") {
		t.Fatalf("only compose labels may be carried: %v", argv)
	}
	if len(argv) <= len(plainArgv) {
		t.Fatalf("argv did not grow")
	}
}

func TestPullWithRetryTriesOnceMore(t *testing.T) {
	oldPull, oldDelay := pullImage, pullRetryDelay
	defer func() { pullImage, pullRetryDelay = oldPull, oldDelay }()
	pullRetryDelay = 0

	calls := 0
	pullImage = func(_ context.Context, ref string) error {
		calls++
		if calls == 1 {
			return errors.New("docker pull: exit status 1: failed to cleanup extract")
		}
		return nil
	}
	if err := pullWithRetry(context.Background(), "a/b@sha256:x"); err != nil || calls != 2 {
		t.Fatalf("a pull that fails once must be tried again and succeed: err=%v calls=%d", err, calls)
	}

	calls = 0
	pullImage = func(_ context.Context, ref string) error { calls++; return fmt.Errorf("try %d failed", calls) }
	err := pullWithRetry(context.Background(), "a/b@sha256:x")
	if err == nil || calls != 2 {
		t.Fatalf("two failures must be reported after exactly two tries: err=%v calls=%d", err, calls)
	}
	if !strings.Contains(err.Error(), "try 2 failed") || !strings.Contains(err.Error(), "try 1 failed") {
		t.Fatalf("the report must carry both reasons, got %q", err)
	}

	calls = 0
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	pullRetryDelay = time.Hour
	pullImage = func(_ context.Context, ref string) error { calls++; return errors.New("boom") }
	if err := pullWithRetry(ctx, "a/b@sha256:x"); err == nil || calls != 1 {
		t.Fatalf("a cancelled update must not wait for a second try: err=%v calls=%d", err, calls)
	}
}

func TestFailureLine(t *testing.T) {
	got := FailureLine("0.2.0", "pull", "docker pull: boom\nsecond line")
	want := "agent update to 0.2.0 failed at pull: docker pull: boom second line"
	if got != want {
		t.Fatalf("FailureLine = %q, want %q", got, want)
	}
}
