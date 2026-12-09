package exec

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Cancelling the context mid-run kills the command's whole process group fast (SIGKILL via Setpgid) and
// returns a non-zero exit — the primitive a signed command_cancel relies on to stop a RUNNING deploy.
func TestRunStreamingCancelKills(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan Result, 1)
	go func() { done <- RunStreaming(ctx, "sleep 30", 60*time.Second, func(string) {}) }()
	time.Sleep(200 * time.Millisecond)
	cancel()
	select {
	case r := <-done:
		if r.ExitCode == 0 {
			t.Fatalf("expected a non-zero exit after cancel, got 0")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cancel did not stop the command within 5s")
	}
}

func TestRunSuccess(t *testing.T) {
	r := Run(context.Background(), "echo hi", 5*time.Second)
	if r.ExitCode != 0 {
		t.Fatalf("expected exit 0, got %d", r.ExitCode)
	}
	if !strings.Contains(r.Output, "hi") {
		t.Fatalf("expected output to contain 'hi', got %q", r.Output)
	}
}

func TestRunNonZeroExit(t *testing.T) {
	r := Run(context.Background(), "exit 3", 5*time.Second)
	if r.ExitCode != 3 {
		t.Fatalf("expected exit 3, got %d", r.ExitCode)
	}
}

// The hub's backup/restore scripts begin with `set -o pipefail`, which dash < 0.5.13
// rejects outright ("Illegal option -o pipefail", exit 2) — that silently broke every
// database backup. Run must use a shell that accepts the option.
func TestRunAcceptsPipefail(t *testing.T) {
	r := Run(context.Background(), "set -e\nset -o pipefail\necho ok", 5*time.Second)
	if r.ExitCode != 0 {
		t.Fatalf("expected exit 0, got %d (output: %q)", r.ExitCode, r.Output)
	}
	if strings.Contains(r.Output, "Illegal option") {
		t.Fatalf("shell rejected pipefail: %q", r.Output)
	}
	if !strings.Contains(r.Output, "ok") {
		t.Fatalf("expected output 'ok', got %q", r.Output)
	}
}

// pipefail must be ACTIVE, not merely accepted: a failing producer in a pipe (a failed
// pg_dump in `pg_dump | gzip > file`) must abort, or a truncated backup would be recorded
// as SUCCESS. With set -e + pipefail the failure stops the script before the next line.
func TestRunPipefailIsActive(t *testing.T) {
	r := Run(context.Background(), "set -e\nset -o pipefail\nfalse | cat\necho unreachable", 5*time.Second)
	if r.ExitCode == 0 {
		t.Fatalf("expected non-zero exit from a failed producer under pipefail, got 0 (output: %q)", r.Output)
	}
	if strings.Contains(r.Output, "unreachable") {
		t.Fatalf("pipefail inactive: a failed producer did not abort the script (output: %q)", r.Output)
	}
}

func TestRunStreamingEmitsChunks(t *testing.T) {
	var mu sync.Mutex
	var chunks []string
	r := RunStreaming(context.Background(), "echo out; echo err 1>&2", 5*time.Second, func(c string) {
		mu.Lock()
		chunks = append(chunks, c)
		mu.Unlock()
	})
	if r.ExitCode != 0 {
		t.Fatalf("expected exit 0, got %d", r.ExitCode)
	}
	if len(chunks) == 0 {
		t.Fatal("expected at least one streamed chunk")
	}
	joined := strings.Join(chunks, "")
	// both stdout and stderr are captured and streamed
	if !strings.Contains(joined, "out") || !strings.Contains(joined, "err") {
		t.Fatalf("expected streamed chunks to contain stdout+stderr, got %q", joined)
	}
	// the accumulated Output mirrors the streamed content
	if !strings.Contains(r.Output, "out") || !strings.Contains(r.Output, "err") {
		t.Fatalf("expected Output to contain stdout+stderr, got %q", r.Output)
	}
}

func TestRunStreamingCapsOutputNotStream(t *testing.T) {
	// Print ~128KB; Output is capped at maxOutput but the live stream is not.
	cmd := fmt.Sprintf("yes x | head -c %d", 128*1024)
	var streamed int
	r := RunStreaming(context.Background(), cmd, 10*time.Second, func(c string) {
		streamed += len(c)
	})
	if r.ExitCode != 0 {
		t.Fatalf("expected exit 0, got %d", r.ExitCode)
	}
	if len(r.Output) > maxOutput+len("\n…(truncated)") {
		t.Fatalf("expected Output capped near %d, got %d", maxOutput, len(r.Output))
	}
	if streamed <= maxOutput {
		t.Fatalf("expected live stream uncapped (>%d), got %d", maxOutput, streamed)
	}
}

// Extra environment reaches the command when passed, and is absent when nil (existing behaviour unchanged).
func TestRunStreamingEnvPassesExtraEnv(t *testing.T) {
	r := RunStreamingEnv(context.Background(), `printf '%s' "$TUGRA_TEST_ENV"`, 5*time.Second, []string{"TUGRA_TEST_ENV=hello"}, nil)
	if r.ExitCode != 0 || r.Output != "hello" {
		t.Fatalf("expected the extra env var, got exit=%d out=%q", r.ExitCode, r.Output)
	}
}

func TestRunStreamingEnvAbsentWhenNil(t *testing.T) {
	t.Setenv("TUGRA_TEST_INHERIT", "inherited")
	r := RunStreamingEnv(context.Background(), `printf '[%s][%s]' "$TUGRA_TEST_ENV" "$TUGRA_TEST_INHERIT"`, 5*time.Second, nil, nil)
	if r.Output != "[][inherited]" {
		t.Fatalf("nil extraEnv must leave the inherited environment untouched and add nothing, got %q", r.Output)
	}
	// The plain wrapper is byte-identical to the nil-env variant.
	w := RunStreaming(context.Background(), `printf '[%s]' "$TUGRA_TEST_ENV"`, 5*time.Second, nil)
	if w.Output != "[]" {
		t.Fatalf("RunStreaming must not add the variable, got %q", w.Output)
	}
}

func TestRunStreamingEnvKeepsInheritedWithExtra(t *testing.T) {
	t.Setenv("TUGRA_TEST_INHERIT", "inherited")
	r := RunStreamingEnv(context.Background(), `printf '%s/%s' "$TUGRA_TEST_INHERIT" "$TUGRA_TEST_ENV"`, 5*time.Second, []string{"TUGRA_TEST_ENV=x"}, nil)
	if r.Output != "inherited/x" {
		t.Fatalf("extra env must be appended to the inherited environment, got %q", r.Output)
	}
}

// A script never rides as an argument: while it runs, no process of the run shows its text in its command line.
func TestScriptIsNotAnArgument(t *testing.T) {
	marker := "tugra-secret-marker-7f3a"
	script := "secret=" + marker + "; ps -eo args | grep -c " + "tugra-secret-marke[r]-7f3a" + " || true"
	r := Run(context.Background(), script, 10*time.Second)
	if r.ExitCode != 0 {
		t.Fatalf("exit %d: %s", r.ExitCode, r.Output)
	}
	if got := strings.TrimSpace(r.Output); got != "0" {
		t.Fatalf("the script text was visible in %s process command line(s)", got)
	}
}

// The private file is gone once the run ends, and a script still sees its own exit code and output.
func TestScriptFileIsRemoved(t *testing.T) {
	r := Run(context.Background(), `echo "$0"; exit 3`, 10*time.Second)
	if r.ExitCode != 3 {
		t.Fatalf("exit %d, want 3", r.ExitCode)
	}
	path := strings.TrimSpace(r.Output)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("script file %q still exists (err=%v)", path, err)
	}
}

// A host where the private script file cannot be created: a command the hub marked SENSITIVE fails CLOSED (it does not run, its text is
// never handed to the shell as an argument); any other command keeps the old fallback and still runs.
func TestSensitiveCommandFailsClosedWithoutPrivateScriptFile(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "ran")
	t.Setenv("TMPDIR", filepath.Join(dir, "does-not-exist")) // os.CreateTemp cannot create the file here
	var chunks []string
	script := "touch " + marker + "; echo tugra-secret-marker-9c1d"
	r := RunStreamingEnvSensitive(context.Background(), script, 10*time.Second, nil, true, func(c string) { chunks = append(chunks, c) })
	if r.ExitCode == 0 {
		t.Fatalf("exit 0: the command ran (%q)", r.Output)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("the sensitive command ran although its private script file could not be created")
	}
	if strings.Contains(r.Output, "tugra-secret-marker-9c1d") || strings.Contains(strings.Join(chunks, ""), "tugra-secret-marker-9c1d") {
		t.Fatalf("the script text leaked into the result: %q", r.Output)
	}
	if !strings.Contains(r.Output, "private script file") {
		t.Fatalf("the failure does not say why: %q", r.Output)
	}
}

// The cleanup that frees a full disk is not sensitive: with no room for a temp file it must still run.
func TestNonSensitiveCommandStillRunsWithoutPrivateScriptFile(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "ran")
	t.Setenv("TMPDIR", filepath.Join(dir, "does-not-exist"))
	for name, run := range map[string]func(string) Result{
		"Run":             func(c string) Result { return Run(context.Background(), c, 10*time.Second) },
		"RunStreamingEnv": func(c string) Result { return RunStreamingEnv(context.Background(), c, 10*time.Second, nil, nil) },
		"Sensitive(false)": func(c string) Result {
			return RunStreamingEnvSensitive(context.Background(), c, 10*time.Second, nil, false, nil)
		},
	} {
		_ = os.Remove(marker)
		r := run("touch " + marker + "; echo freed")
		if r.ExitCode != 0 || strings.TrimSpace(r.Output) != "freed" {
			t.Fatalf("%s: exit %d output %q", name, r.ExitCode, r.Output)
		}
		if _, err := os.Stat(marker); err != nil {
			t.Fatalf("%s: the command did not run: %v", name, err)
		}
	}
}

// The cap keeps the first maxOutput bytes. A write that fills the buffer EXACTLY is not a cut by itself, but the next write is dropped whole:
// that output must say it was cut (the hub re-measures a backup's size from a cut output instead of trusting it).
// what the agent leaves at the end of a cut output (the hub reads it)
const markForTest = "\n…(truncated)"

func TestChunkWriterMarksTruncationAtTheExactBoundary(t *testing.T) {
	w := &chunkWriter{}
	if _, err := w.Write([]byte(strings.Repeat("a", maxOutput))); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(w.buf.String(), "truncated") {
		t.Fatalf("an output that exactly fills the cap is not cut yet")
	}
	if n, _ := w.Write([]byte("more")); n != 4 {
		t.Fatalf("Write must report the whole chunk as taken, got %d", n)
	}
	if !strings.HasSuffix(w.buf.String(), "…(truncated)") {
		t.Fatalf("a dropped write after an exactly full buffer must leave the truncation mark, got tail %q", w.buf.String()[maxOutput:])
	}
	w.Write([]byte("again"))
	if strings.Count(w.buf.String(), "…(truncated)") != 1 {
		t.Fatalf("the mark is written once")
	}
	if len(w.buf.String()) != maxOutput+len(markForTest) {
		t.Fatalf("nothing but the first %d bytes and the mark is kept, got %d", maxOutput, len(w.buf.String()))
	}
}

func TestChunkWriterMarksTruncationInsideAWrite(t *testing.T) {
	w := &chunkWriter{}
	w.Write([]byte(strings.Repeat("a", maxOutput-10)))
	w.Write([]byte(strings.Repeat("b", 100)))
	out := w.buf.String()
	if !strings.HasSuffix(out, "…(truncated)") || len(out) != maxOutput+len(markForTest) {
		t.Fatalf("a write that crosses the cap keeps what fits and the mark, got len %d", len(out))
	}
}

// The real run, at the boundary: a command that prints exactly maxOutput bytes and then one more write.
func TestRunMarksTruncationWhenALaterWriteIsDropped(t *testing.T) {
	r := Run(context.Background(), fmt.Sprintf("head -c %d /dev/zero | tr '\\0' x; sleep 0.2; echo tail", maxOutput), 10*time.Second)
	if r.ExitCode != 0 {
		t.Fatalf("exit %d", r.ExitCode)
	}
	if !strings.HasSuffix(r.Output, "…(truncated)") {
		t.Fatalf("expected the truncation mark after a later write was dropped, got tail %q", r.Output[len(r.Output)-20:])
	}
	exact := Run(context.Background(), fmt.Sprintf("head -c %d /dev/zero | tr '\\0' x", maxOutput), 10*time.Second)
	if strings.Contains(exact.Output, "truncated") || len(exact.Output) != maxOutput {
		t.Fatalf("an output of exactly the cap is whole, got len %d", len(exact.Output))
	}
}

// Row 27 of the project-move matrix (a Redis restore that finishes in a few seconds): the hub's stall watcher is a background subshell that
// holds the run's output open and looks for its script every second (backups/backup-script.ts `stallWatchLines`). The agent waits for that output
// to close and cuts the run with "WaitDelay expired" when it is still open WaitDelay (5 s) after the script ended. A watcher that leaves within a
// second of its script is never cut, even when a later EXIT trap replaced the one that stops it; one that outlives it is (the control).
func TestRunStreamingWatcherThatLeavesWithItsScriptIsNotCutByWaitDelay(t *testing.T) {
	watcher := "( set +e; while sleep 1 </dev/null >/dev/null 2>&1; do kill -0 $$ 2>/dev/null || exit 0; done ) &\n"
	t0 := time.Now()
	r := RunStreaming(context.Background(), watcher+"trap 'true' EXIT\nsleep 0.3\necho restored", 60*time.Second, func(string) {})
	took := time.Since(t0)
	if r.ExitCode != 0 || !strings.Contains(r.Output, "restored") {
		t.Fatalf("a quick restore with its watcher must succeed, got exit %d output %q", r.ExitCode, r.Output)
	}
	if strings.Contains(r.Output, "WaitDelay") {
		t.Fatalf("the agent cut the run: %q", r.Output)
	}
	if took > 4*time.Second {
		t.Fatalf("the run held on %v after a 0.3 s script: the watcher did not leave within a second of its script", took)
	}
}

func TestRunStreamingWatcherThatOutlivesItsScriptIsCutByWaitDelay(t *testing.T) {
	if testing.Short() {
		t.Skip("takes the WaitDelay")
	}
	straggler := "( sleep 9 ) &\n"
	r := RunStreaming(context.Background(), straggler+"echo restored", 60*time.Second, func(string) {})
	if !strings.Contains(r.Output, "WaitDelay") {
		t.Fatalf("control: a straggler that holds the output must be cut by WaitDelay, got exit %d output %q", r.ExitCode, r.Output)
	}
}
