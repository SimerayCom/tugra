//go:build !linux

package terminal

import "syscall"

// dupCloexec duplicates fd and sets close-on-exec under the fork lock, the portable way to keep a concurrently started child
// from inheriting the copy.
func dupCloexec(fd int) (int, error) {
	syscall.ForkLock.RLock()
	defer syscall.ForkLock.RUnlock()
	nfd, err := syscall.Dup(fd)
	if err != nil {
		return -1, err
	}
	syscall.CloseOnExec(nfd)
	return nfd, nil
}
