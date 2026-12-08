//go:build linux

package terminal

import "syscall"

// dupCloexec duplicates fd with close-on-exec set atomically, so no concurrently started child can inherit the copy.
func dupCloexec(fd int) (int, error) {
	r, _, errno := syscall.Syscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_DUPFD_CLOEXEC, 0)
	if errno != 0 {
		return -1, errno
	}
	return int(r), nil
}
