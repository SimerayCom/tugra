// Package pid1 lets the agent be the first process of its container.
//
// The first process of a PID namespace inherits every orphan in it: when a shell script of the hub leaves a background
// process behind, that process becomes a child of PID 1, and only PID 1 can collect it once it ends. An agent that runs as
// PID 1 and does not do that keeps one dead entry in the process table for each of them, for as long as it runs.
//
// The agent cannot collect them itself: "wait for any child" would also take the exit status of the commands it started and
// is waiting for (os/exec). So PID 1 starts the agent again as its only child and then does nothing but collect, forward
// signals and end with the agent's own exit code. Nothing in the container's settings changes, so an agent that was started by
// compose, by the install command or by its own update behaves the same.
package pid1
