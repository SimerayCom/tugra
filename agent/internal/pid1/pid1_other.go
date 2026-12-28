//go:build !linux

package pid1

// Supervise does nothing: the agent's container is always Linux.
func Supervise() {}
