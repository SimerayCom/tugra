//go:build linux

package pid1

import (
	"log"
	"os"
	"os/signal"
	"syscall"
)

// forwarded are the signals that are meant for the agent. SIGCHLD, SIGURG and SIGPIPE belong to this process and its runtime.
var forwarded = []os.Signal{syscall.SIGTERM, syscall.SIGINT, syscall.SIGQUIT, syscall.SIGHUP, syscall.SIGUSR1, syscall.SIGUSR2}

// Supervise returns at once unless this process is PID 1. As PID 1 it runs the agent as a child and never returns: the process ends with
// the agent's exit code. If the child cannot be started it logs why and returns, and the caller goes on as the agent itself: a server is
// better off with an agent that leaves dead entries behind than without one.
//
// The child is never PID 1 of the same namespace, so it cannot end up here again.
func Supervise() {
	if os.Getpid() != 1 {
		return
	}
	code, err := run(os.Args, os.Environ())
	if err != nil {
		log.Printf("warning: could not start the agent as a child process (%v); ended background processes will stay in the process table", err)
		return
	}
	os.Exit(code)
}

// run starts this same binary with argv and env, collects every process that ends until that child does, and returns the child's exit code
// (128 + the signal's number when a signal ended it). An error means that nothing was started.
func run(argv, env []string) (int, error) {
	// Before the start, so a stop that arrives in between is kept and forwarded.
	sigs := make(chan os.Signal, 16)
	signal.Notify(sigs, forwarded...)

	// The path and not /proc/self/exe: the kernel names a process after the file it was started from, and `ps` should say tugra-agent.
	exe, err := os.Executable()
	if err != nil {
		exe = "/proc/self/exe"
	}
	// syscall.ForkExec and not os/exec or os.StartProcess: both would want to wait for the child themselves.
	child, err := syscall.ForkExec(exe, argv, &syscall.ProcAttr{Env: env, Files: []uintptr{0, 1, 2}})
	if err != nil {
		signal.Stop(sigs)
		return 0, err
	}
	go func() {
		for s := range sigs {
			// To the agent alone, as before: it decides what happens to the commands it runs.
			_ = syscall.Kill(child, s.(syscall.Signal))
		}
	}()
	return collect(child), nil
}

// collect waits for any child until `child` has ended.
func collect(child int) int {
	for {
		var ws syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &ws, 0, nil)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			// ECHILD: no child is left, so the agent is gone without a status to pass on.
			log.Printf("the agent process ended without an exit status: %v", err)
			return 1
		}
		if pid != child {
			continue
		}
		if ws.Signaled() {
			return 128 + int(ws.Signal())
		}
		return ws.ExitStatus()
	}
}
