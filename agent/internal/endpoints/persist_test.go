package endpoints

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// A stalled write of the state file must not block readers of the in-memory list: the supervisor calls Order() before every
// redial, and it cannot wait for a disk that has stopped answering. The new list is already visible while it is being saved.
func TestStalledPersistenceDoesNotBlockReaders(t *testing.T) {
	path := filepath.Join(t.TempDir(), "endpoints.json")
	m, err := Open(path, Endpoint{URL: "wss://boot.example.com/agent"}, false)
	if err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	m.writeFile = func(name string, b []byte, perm os.FileMode) error {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
		return os.WriteFile(name, b, perm)
	}
	applied := make(chan error, 1)
	go func() {
		_, err := m.Apply(5, []Endpoint{{URL: "wss://a.example.com/agent"}, {URL: "wss://b.example.com/agent"}})
		applied <- err
	}()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("the write never started")
	}
	read := make(chan []Endpoint, 1)
	go func() { read <- m.Order(); _ = m.Rev(); _ = m.Primary(); _ = m.AllowPlain(); _ = m.Bootstrap() }()
	select {
	case o := <-read:
		if len(o) < 1 || o[0].URL != "wss://a.example.com/agent" {
			t.Fatalf("Order() during the save = %v, want the NEW list (published before the write)", o)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Order() is blocked behind a stalled state-file write")
	}
	close(release)
	if err := <-applied; err != nil {
		t.Fatal(err)
	}
	re, _ := Open(path, Endpoint{URL: "wss://boot.example.com/agent"}, false)
	if re.Rev() != 5 {
		t.Fatalf("after the write finished the file holds rev %d, want 5", re.Rev())
	}
}

// Saves are serialized and ordered: whichever list was published last is what ends up on disk, even if an older snapshot's
// write is the one that arrives late.
func TestLateOlderSnapshotNeverOverwritesANewerOne(t *testing.T) {
	path := filepath.Join(t.TempDir(), "endpoints.json")
	m, _ := Open(path, Endpoint{URL: "wss://boot.example.com/agent"}, false)
	first := make(chan struct{})
	release := make(chan struct{})
	calls := 0
	m.writeFile = func(name string, b []byte, perm os.FileMode) error {
		calls++
		if calls == 1 {
			close(first)
			<-release // the first (older) snapshot's write is held up
		}
		return os.WriteFile(name, b, perm)
	}
	d1 := make(chan error, 1)
	go func() { _, err := m.Apply(1, []Endpoint{{URL: "wss://old.example.com/agent"}}); d1 <- err }()
	<-first
	d2 := make(chan error, 1)
	go func() { _, err := m.Apply(2, []Endpoint{{URL: "wss://new.example.com/agent"}}); d2 <- err }()
	time.Sleep(100 * time.Millisecond) // the second one is waiting for its turn to write
	close(release)
	if err := <-d1; err != nil {
		t.Fatal(err)
	}
	if err := <-d2; err != nil {
		t.Fatal(err)
	}
	re, _ := Open(path, Endpoint{URL: "wss://boot.example.com/agent"}, false)
	if re.Rev() != 2 || re.Primary().URL != "wss://new.example.com/agent" {
		t.Fatalf("the file holds rev %d primary %s, want rev 2 and the new list", re.Rev(), re.Primary().URL)
	}
}
