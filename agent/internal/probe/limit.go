package probe

import (
	"sync"
	"time"
)

// How much this agent probes, whatever the hub asks for. Eight monitors a second is far more than a team has, and far too little for looking
// through a range of ports.
const (
	maxAtOnce    = 16
	maxPerMinute = 480
)

type limiter struct {
	mu      sync.Mutex
	running int
	count   int
	window  time.Time
}

var limit limiter

func (l *limiter) enter(now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.Sub(l.window) >= time.Minute || now.Before(l.window) {
		l.window, l.count = now, 0
	}
	if l.running >= maxAtOnce || l.count >= maxPerMinute {
		return false
	}
	l.running++
	l.count++
	return true
}

func (l *limiter) leave() {
	l.mu.Lock()
	l.running--
	l.mu.Unlock()
}
