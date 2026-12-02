package drains

import (
	"bufio"
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/SimerayCom/tugra/agent/internal/protocol"
)

// The local log store: every line of a Tugra app container is appended to
// <root>/<app>/<YYYY-MM-DD>.log ("<RFC3339Nano> <stream> <message>"), so an app's logs outlive the container that wrote them (a deploy,
// a restart, a move all replace containers and `docker logs` forgets everything with them). A rolling copy (`__rollout`) and a kept
// predecessor (`__prev`) write into their app's directory. Files older than the retention, and the oldest files over the size cap, go.
const (
	defaultStoreRoot  = "/etc/tugra/app-logs"
	defaultStoreDays  = 7
	defaultStoreMaxMB = 200
	storeSweepEvery   = 10 * time.Minute
)

// storeRoot is a variable so tests write into a temp dir.
var storeRoot = defaultStoreRoot

// storeDirRe is what a directory name may be: the container name with the rolling suffixes cut off.
var storeDirRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)

// storeDirOf maps a container name to its app's directory name ("" = not stored).
func storeDirOf(container string) string {
	n := strings.TrimPrefix(container, "/")
	for _, suf := range []string{"__rollout", "__prev"} {
		n = strings.TrimSuffix(n, suf)
	}
	if !strings.HasPrefix(n, "tugra_") || !storeDirRe.MatchString(n) {
		return ""
	}
	return n
}

type fileSender struct {
	root     string
	days     int
	maxBytes int64
	now      func() time.Time

	mu        sync.Mutex
	lastSweep time.Time
}

func newFileSender(cfg protocol.DrainCfg) (Sender, error) {
	days, maxMB := defaultStoreDays, defaultStoreMaxMB
	if o := cfg.Options; o != nil {
		if o.RetainDays != nil {
			days = *o.RetainDays
		}
		if o.MaxMB != nil {
			maxMB = *o.MaxMB
		}
	}
	if days < 1 || days > 90 || maxMB < 10 || maxMB > 10240 {
		return nil, errors.New("bad log store limits")
	}
	return &fileSender{root: storeRoot, days: days, maxBytes: int64(maxMB) << 20, now: time.Now}, nil
}

func (s *fileSender) Send(_ context.Context, lines []LogLine) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	byFile := map[string][]LogLine{}
	for _, l := range lines {
		dir := storeDirOf(l.Container)
		if dir == "" {
			continue
		}
		ts := l.TS
		if ts.IsZero() {
			ts = s.now()
		}
		f := filepath.Join(s.root, dir, ts.UTC().Format("2006-01-02")+".log")
		byFile[f] = append(byFile[f], LogLine{Container: l.Container, Message: l.Message, TS: ts, Stream: l.Stream})
	}
	for path, ls := range byFile {
		if err := appendLines(path, ls); err != nil {
			return err
		}
	}
	if s.now().Sub(s.lastSweep) >= storeSweepEvery {
		s.lastSweep = s.now()
		s.sweep()
	}
	return nil
}

func appendLines(path string, lines []LogLine) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o640)
	if err != nil {
		return err
	}
	w := bufio.NewWriter(f)
	for _, l := range lines {
		stream := l.Stream
		if stream == "" {
			stream = "stdout"
		}
		msg := strings.ReplaceAll(strings.TrimRight(l.Message, "\r\n"), "\n", "\\n")
		w.WriteString(l.TS.UTC().Format(time.RFC3339Nano))
		w.WriteByte(' ')
		w.WriteString(stream)
		w.WriteByte(' ')
		w.WriteString(msg)
		w.WriteByte('\n')
	}
	if err := w.Flush(); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// sweep removes, per app directory, the day files older than the retention, then the oldest files while the directory is over the cap
// (today's file is kept even when it alone is over: it is the one being written).
func (s *fileSender) sweep() {
	apps, err := os.ReadDir(s.root)
	if err != nil {
		return
	}
	cutoff := s.now().UTC().AddDate(0, 0, -s.days).Format("2006-01-02")
	today := s.now().UTC().Format("2006-01-02")
	for _, a := range apps {
		if !a.IsDir() || !storeDirRe.MatchString(a.Name()) {
			continue
		}
		dir := filepath.Join(s.root, a.Name())
		ents, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		type day struct {
			name string
			size int64
		}
		var days []day
		var total int64
		for _, e := range ents {
			n := e.Name()
			if e.IsDir() || !strings.HasSuffix(n, ".log") || len(n) != len("2006-01-02.log") {
				continue
			}
			if strings.TrimSuffix(n, ".log") < cutoff {
				os.Remove(filepath.Join(dir, n))
				continue
			}
			info, err := e.Info()
			if err != nil {
				continue
			}
			days = append(days, day{n, info.Size()})
			total += info.Size()
		}
		sort.Slice(days, func(i, j int) bool { return days[i].name < days[j].name })
		for _, d := range days {
			if total <= s.maxBytes || strings.TrimSuffix(d.name, ".log") == today {
				break
			}
			if os.Remove(filepath.Join(dir, d.name)) == nil {
				total -= d.size
			}
		}
	}
}

func (s *fileSender) Close() {}
