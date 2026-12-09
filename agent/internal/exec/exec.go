// Package exec runs shell commands the hub asks the agent to execute.
// (Capability scopes / allowlists are a P1 hardening — see GUVENLIK-MIMARISI.)
package exec

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
)

const maxOutput = 64 * 1024

type Result struct {
	ExitCode int
	Output   string
}

// chunkWriter fans combined stdout+stderr out to a live callback (uncapped, for
// real-time streaming) while also accumulating a capped copy for Result.Output.
type chunkWriter struct {
	mu      sync.Mutex
	onChunk func(string)
	buf     strings.Builder
	total   int
	capped  bool
	marked  bool
}

// truncatedMark ends a Result.Output that was cut at maxOutput. The hub reads it as "this output is not the whole run".
const truncatedMark = "\n…(truncated)"

func (w *chunkWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.onChunk != nil {
		w.onChunk(string(p))
	}
	if w.total < maxOutput {
		room := maxOutput - w.total
		if len(p) <= room {
			w.buf.Write(p)
			w.total += len(p)
		} else {
			w.buf.Write(p[:room])
			w.total += room
			w.capped = true
		}
	} else if len(p) > 0 {
		// The buffer was filled EXACTLY by an earlier write and this one is dropped whole: still a cut output.
		w.capped = true
	}
	if w.capped && !w.marked {
		w.buf.WriteString(truncatedMark)
		w.marked = true
	}
	return len(p), nil
}

// shellBin is the interpreter used to run the hub's command scripts. Those scripts use
// `set -o pipefail` (so a failed producer in `pg_dump | gzip > file` fails the whole
// pipeline instead of silently writing a truncated backup), which POSIX sh / dash < 0.5.13
// do not support — dash aborts on `set: Illegal option -o pipefail` before anything runs.
// Prefer bash (the agent image ships it); fall back to sh so an unusual image without bash
// still runs the non-pipefail scripts.
var shellBin = func() string {
	if p, err := exec.LookPath("bash"); err == nil {
		return p
	}
	return "sh"
}()

// Run executes `command` via the resolved shell (bash, else sh), capturing combined stdout+stderr.
func Run(ctx context.Context, command string, timeout time.Duration) Result {
	return RunStreaming(ctx, command, timeout, nil)
}

// RunStreaming is like Run but also invokes onChunk for each write of the
// command's combined output as it is produced (live streaming). onChunk may be
// nil. The returned Result.Output is capped at maxOutput; the live stream is not.
func RunStreaming(ctx context.Context, command string, timeout time.Duration, onChunk func(string)) Result {
	return RunStreamingEnv(ctx, command, timeout, nil, onChunk)
}

// RunStreamingEnv is RunStreaming plus extra KEY=VALUE environment entries appended to the agent's own
// environment. With no extra entries cmd.Env stays nil (the child inherits the process environment exactly as
// before), so every existing caller behaves byte-identically.
func RunStreamingEnv(ctx context.Context, command string, timeout time.Duration, extraEnv []string, onChunk func(string)) Result {
	return RunStreamingEnvSensitive(ctx, command, timeout, extraEnv, false, onChunk)
}

// RunStreamingEnvSensitive is RunStreamingEnv with the hub's `sensitive` mark for the command (its script carries secrets: a git token or deploy
// key, registry or storage credentials, the deploy's environment). The two differ only when the private script file cannot be created:
//   - a sensitive command FAILS CLOSED (exit -1, the command does not run, its text is never passed to a shell as an argument);
//   - any other command keeps the old fallback (`-c <script>`) with a warning on stderr that names no part of the script. The disk cleanup that
//     frees a full disk is such a command: it must still run on the host where it cannot create a temp file.
func RunStreamingEnvSensitive(ctx context.Context, command string, timeout time.Duration, extraEnv []string, sensitive bool, onChunk func(string)) Result {
	c, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// The script goes to the shell as a private file, not as `-c <script>`: an argument is readable by every user of the host in
	// /proc/<pid>/cmdline for as long as the script runs, and a script can carry credentials (a database password, an S3 key, a backup
	// passphrase, a git token, the deploy's marker nonce). The file is 0600, owned by the agent's user, and removed when the run ends.
	args := []string{"-c", command}
	if f, err := writeScript(command); err == nil {
		defer os.Remove(f)
		args = []string{f}
	} else if sensitive {
		msg := "the agent could not create its private script file, so it did not run this command (it will not pass a script that carries secrets on the command line): " + err.Error()
		if onChunk != nil {
			onChunk(msg)
		}
		return Result{ExitCode: -1, Output: msg}
	} else {
		// Deliberately open (a design decision, not an oversight): a command that is NOT marked sensitive (a plain frame, which is also all an
		// older hub can send) keeps this fallback, because the cleanup that frees a full disk is such a command and must run where no temp
		// file can be made. An older hub does not exist after an upgrade (hub and agents ship together); the hub never sends a script that
		// carries secrets without the signed flag, and refuses to send one at all to an agent that cannot honour it.
		fmt.Fprintln(os.Stderr, "warning: could not create a private script file; running a command with the script on the shell command line:", err.Error())
	}
	cmd := exec.CommandContext(c, shellBin, args...)
	if len(extraEnv) > 0 {
		cmd.Env = append(os.Environ(), extraEnv...)
	}
	// Run in its own process group and kill the whole group on timeout/cancel; otherwise only `sh`
	// dies and its docker/git children linger holding the output pipes. WaitDelay force-closes the
	// pipes if a straggler still holds them after the kill.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 5 * time.Second
	cw := &chunkWriter{onChunk: onChunk}
	cmd.Stdout = cw
	cmd.Stderr = cw

	err := cmd.Run()
	out := cw.buf.String()

	code := 0
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			code = -1
			tail := "\n" + err.Error()
			out += tail
			if onChunk != nil {
				onChunk(tail)
			}
		}
	}
	return Result{ExitCode: code, Output: out}
}

// writeScript stores a command in a new 0600 file for the shell to read, and returns its path.
func writeScript(command string) (string, error) {
	f, err := os.CreateTemp("", "tugra-cmd-*.sh")
	if err != nil {
		return "", err
	}
	name := f.Name()
	if _, err := f.WriteString(command); err != nil {
		f.Close()
		os.Remove(name)
		return "", err
	}
	if err := f.Close(); err != nil {
		os.Remove(name)
		return "", err
	}
	return name, nil
}
