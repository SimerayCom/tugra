// Package terminal runs interactive PTY sessions (web shell) the hub asks for.
// A session wraps either a host shell or a container shell
// (`docker exec -it <name> …`) attached to a pseudo-terminal so stdin, resize
// and ANSI output all work like a real terminal. It prefers an interactive bash
// when one exists (so Ctrl+A/E/R line-editing and history work), else POSIX sh.
package terminal

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/creack/pty"
)

// A container target must be a plain docker name/id: an alphanumeric first char, then [A-Za-z0-9_.-].
// This blocks a leading "-" (which `docker exec` would parse as a flag → option injection) and any
// shell-ish metacharacter. The host shell uses target=="" and skips this.
var targetRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)

// Prefer an interactive bash when the shell has one (emacs line-editing: Ctrl+A/E/R + history), else fall
// back to POSIX sh. `exec` replaces the process so signals and the PTY attach to the real shell.
const shellCmd = "command -v bash >/dev/null 2>&1 && exec bash || exec sh"

// The agent runs in a container, so a plain shell here is the AGENT container's shell (its own filesystem, no host
// PATH: no pm2, no /home/<site>). A host shell therefore enters the host's namespaces from a short-lived helper made
// from the agent's own image (no pull): privileged, host PID/net/IPC/UTS, `nsenter -t 1` into PID 1's mount, UTS, IPC,
// net and PID namespaces, then a root login shell so the host's profile (nvm, pm2, PATH) loads. This grants nothing
// new: the agent already holds the Docker socket, which is root on the host; it makes "host shell" mean the host.
const hostLogin = "cd /root 2>/dev/null || cd /; if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi"

// hostShellCommand builds the helper command for image img and container name. Separate for tests.
func hostShellCommand(img, name string) *exec.Cmd {
	return exec.Command("docker", "run", "--rm", "-i", "-t",
		"--name", name, "--label", "tugra.role=host-shell", "--pull", "never",
		"--privileged", "--pid", "host", "--network", "host", "--ipc", "host", "--uts", "host",
		"--entrypoint", "nsenter", img,
		"-t", "1", "-m", "-u", "-i", "-n", "-p", "--", "sh", "-c", hostLogin)
}

// Input is queued, not written inline: a foreground process that stops reading stdin fills the PTY buffer and blocks
// the write, which must never happen on the goroutine that serves the hub socket (it would stop answering pings).
const (
	maxQueuedInputChunks = 1024
	maxQueuedInputBytes  = 8 << 20
)

// ErrInputQueueFull is returned by Input when the shell is not draining its stdin; the caller fails the session.
var ErrInputQueueFull = errors.New("terminal input queue full: the shell is not reading its input")

// Session is a single live PTY-backed shell.
type Session struct {
	in         chan []byte   // ordered stdin chunks, drained by inputLoop
	inBytes    atomic.Int64  // bytes queued in `in`
	closed     chan struct{} // closed by Close: stops inputLoop even while it is blocked on a full PTY
	inputDone  chan struct{} // closed when inputLoop has returned
	outputDone chan struct{} // closed when the output reader goroutine has returned
	ptmx       *os.File
	cmd        *exec.Cmd
	closeOnce  sync.Once
	reapOnce   sync.Once
	// sigMu owns the right to signal the shell's process group: nobody may signal it once the leader has been reaped, because
	// its numeric ID is then free to be reused by an unrelated group.
	sigMu    sync.Mutex
	reaped   bool
	kill     func(s *Session, pgid int) // how the group is signalled; copied from killGroup at Start so a test can swap it safely
	waited   atomic.Bool                // set the moment cmd.Wait has returned (tests assert no signal follows it)
	exitCode int
	helper   string // host-shell helper container to remove on Close ("" = none)
}

// Start launches a shell on a PTY. target=="" runs a host shell; otherwise it
// execs into that container (target is validated against targetRe first). The
// shell prefers bash and falls back to sh. onData receives raw output bytes as
// they arrive; onExit fires exactly once when the shell ends.
func Start(target string, cols, rows int, onData func([]byte), onExit func(exitCode int)) (*Session, error) {
	var cmd *exec.Cmd
	helper := ""
	if target == "" {
		if img := os.Getenv("TUGRA_AGENT_IMAGE"); img != "" {
			helper = fmt.Sprintf("tugra-host-shell-%d", time.Now().UnixNano())
			cmd = hostShellCommand(img, helper)
		} else {
			// Not running from the published image (dev binary on a host): this shell already is the host's.
			cmd = exec.Command("sh", "-c", shellCmd)
		}
	} else {
		if !targetRe.MatchString(target) {
			return nil, fmt.Errorf("invalid container target %q", target)
		}
		cmd = exec.Command("docker", "exec", "-i", "-t", target, "sh", "-c", shellCmd)
	}
	cmd.Env = append(os.Environ(), "TERM=xterm-256color")

	winsize := &pty.Winsize{Cols: clampSize(cols, 80), Rows: clampSize(rows, 24)}
	ptmx, err := pty.StartWithSize(cmd, winsize)
	if err != nil {
		return nil, err
	}
	// Reads and writes on the master must be cancellable (see pollable). If that cannot be set up there is no safe fallback:
	// stop the child and give the master back instead of starting a session that could pin its goroutines for good.
	cancellable, err := pollable(ptmx)
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		_ = ptmx.Close()
		return nil, fmt.Errorf("terminal: cannot make the PTY cancellable: %w", err)
	}

	s := &Session{kill: killGroup, ptmx: cancellable, cmd: cmd, helper: helper, in: make(chan []byte, maxQueuedInputChunks), closed: make(chan struct{}), inputDone: make(chan struct{}), outputDone: make(chan struct{})}
	go s.inputLoop()
	go func() {
		defer close(s.outputDone)
		buf := make([]byte, 32*1024)
		for {
			n, readErr := s.ptmx.Read(buf)
			if n > 0 && onData != nil {
				chunk := make([]byte, n)
				copy(chunk, buf[:n])
				onData(chunk)
			}
			if readErr != nil {
				break
			}
		}
		code := s.reap()
		// However the shell ended, release the session (input worker, PTY, helper) BEFORE telling the caller it is over:
		// the caller drops its reference on exit, so nothing else would ever stop them.
		s.teardown()
		select { // the worker leaves promptly once closed; never hold up the exit notice for a wedged write
		case <-s.inputDone:
		case <-time.After(2 * time.Second):
		}
		if onExit != nil {
			onExit(code)
		}
	}()
	return s, nil
}

// Input queues stdin bytes for the shell and returns at once, in order with earlier chunks. It never blocks: when the
// shell is not reading (the queue is full) it returns ErrInputQueueFull and the caller should end the session.
func (s *Session) Input(p []byte) error {
	if len(p) == 0 {
		return nil
	}
	select {
	case <-s.closed:
		return os.ErrClosed
	default:
	}
	if s.inBytes.Add(int64(len(p))) > maxQueuedInputBytes {
		s.inBytes.Add(-int64(len(p)))
		return ErrInputQueueFull
	}
	select {
	case s.in <- p:
		return nil
	default:
		s.inBytes.Add(-int64(len(p)))
		return ErrInputQueueFull
	}
}

// inputLoop is the only writer of queued input. A write blocked on a full PTY ends when Close kills the shell and closes
// the PTY.
func (s *Session) inputLoop() {
	defer close(s.inputDone)
	for {
		select {
		case <-s.closed:
			return
		case p := <-s.in:
			_, err := s.ptmx.Write(p)
			s.inBytes.Add(-int64(len(p)))
			if err != nil {
				s.teardown() // the PTY is unusable: end the session the same way as any other failure
				return
			}
		}
	}
}

// Write sends stdin bytes to the shell, blocking until the PTY accepts them (tests and direct callers; the hub socket
// reader uses Input).
func (s *Session) Write(p []byte) (int, error) {
	return s.ptmx.Write(p)
}

// Resize updates the PTY window size.
func (s *Session) Resize(cols, rows int) error {
	return setWinsize(s.ptmx, &pty.Winsize{Cols: clampSize(cols, 80), Rows: clampSize(rows, 24)})
}

// Close terminates the shell and releases the PTY (idempotent). The reader goroutine
// then hits EOF, reaps the process and fires onExit — no zombies, no double Wait.
func (s *Session) Close() { s.teardown() }

// teardown is the one idempotent release path: explicit Close, input overflow and the shell ending by itself all end
// here. It stops the input worker (also when it is blocked on a full PTY), kills the shell if it is still running,
// closes the PTY and removes the host-shell helper container.
func (s *Session) teardown() {
	s.closeOnce.Do(func() {
		close(s.closed)
		// The shell is a session leader (pty.Start sets Setsid): signal its whole process group, so what it started in that
		// group goes too, then the shell itself.
		s.signalGroup()
		if p := s.cmd.Process; p != nil {
			_ = p.Kill()
		}
		// A descendant may still hold the slave open (a background job that ignores the hangup): wake any read or write
		// blocked on the master BEFORE closing it, so no goroutine stays behind.
		_ = s.ptmx.SetDeadline(time.Now())
		_ = s.ptmx.Close()
		// Killing the docker CLI does not stop the helper it started: remove it so no host shell outlives the session.
		if s.helper != "" {
			go func(name string) {
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				_ = exec.CommandContext(ctx, "docker", "rm", "-f", name).Run()
			}(s.helper)
		}
	})
}

// killGroup signals a process group. A variable so a test can observe WHEN signals are sent.
var killGroup = func(s *Session, pgid int) { _ = syscall.Kill(-pgid, syscall.SIGKILL) }

// signalGroup kills the shell's process group — only while the leader has not been reaped. The group ID is the leader's
// PID, which stays reserved until Wait reaps it; afterwards it may belong to an unrelated group, and a signal would hit that.
func (s *Session) signalGroup() {
	s.sigMu.Lock()
	defer s.sigMu.Unlock()
	if s.reaped {
		return
	}
	if p := s.cmd.Process; p != nil && p.Pid > 0 {
		s.kill(s, p.Pid)
	}
}

// reap waits for the process exactly once and caches its exit code. The group is signalled FIRST, while the leader is still
// unreaped, and from the moment it is marked reaped no teardown signals anything again.
func (s *Session) reap() int {
	s.reapOnce.Do(func() {
		s.signalGroup()
		s.sigMu.Lock()
		s.reaped = true
		s.sigMu.Unlock()
		err := s.cmd.Wait()
		s.waited.Store(true)
		if err == nil {
			s.exitCode = 0
		} else if ee, ok := err.(*exec.ExitError); ok {
			s.exitCode = ee.ExitCode()
		} else {
			s.exitCode = -1
		}
	})
	return s.exitCode
}

func clampSize(v, fallback int) uint16 {
	if v <= 0 || v > 1000 {
		return uint16(fallback)
	}
	return uint16(v)
}

// pollable returns the PTY master registered with the runtime poller, so a read or write blocked on it can be cancelled
// (SetDeadline) and Close wakes it. The pty library calls Fd() while opening, which leaves the master in blocking mode, where
// neither works: a descendant that keeps the slave open would then pin the goroutines for good. There is no blocking
// fallback: any step that fails is an error, and f is left for the caller to close.
func pollable(f *os.File) (*os.File, error) {
	fd, err := dupCloexec(int(f.Fd()))
	if err != nil {
		return nil, err
	}
	if err := syscall.SetNonblock(fd, true); err != nil {
		_ = syscall.Close(fd)
		return nil, err
	}
	nf := os.NewFile(uintptr(fd), f.Name())
	if err := nf.SetDeadline(time.Time{}); err != nil { // the poller refused the descriptor
		_ = nf.Close()
		return nil, err
	}
	_ = f.Close()
	return nf, nil
}

// setWinsize is pty.Setsize without f.Fd(), which would put the poller-registered master back into blocking mode.
func setWinsize(f *os.File, ws *pty.Winsize) error {
	rc, err := f.SyscallConn()
	if err != nil {
		return err
	}
	var errno syscall.Errno
	if err := rc.Control(func(fd uintptr) {
		_, _, errno = syscall.Syscall(syscall.SYS_IOCTL, fd, syscall.TIOCSWINSZ, uintptr(unsafe.Pointer(ws)))
	}); err != nil {
		return err
	}
	if errno != 0 {
		return errno
	}
	return nil
}
