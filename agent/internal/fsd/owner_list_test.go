package fsd

import (
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The owner lookup is Linux-only, so it is stubbed: the wire shape is what these check.
func TestListCarriesOwnerAndSpecialBits(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "up")
	if err := os.Mkdir(p, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, 0o775|fs.ModeSetgid|fs.ModeSticky); err != nil {
		t.Fatal(err)
	}
	orig := listOwner
	t.Cleanup(func() { listOwner = orig })
	wire := func() string {
		es, _, err := List(dir, "")
		if err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(es)
		return string(b)
	}

	listOwner = func(fs.FileInfo) (int, int, bool) { return 0, 0, true }
	got := wire()
	for _, want := range []string{`"uid":0`, `"gid":0`, `"perm":"3775"`, `"mode":"-rwxrwxr-x"`} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %s in %s", want, got)
		}
	}
	// The helper's passwd file is not the app's: ids only.
	if strings.Contains(got, "uname") || strings.Contains(got, "gname") {
		t.Errorf("volume listing must not name owners: %s", got)
	}

	listOwner = func(fs.FileInfo) (int, int, bool) { return 0, 0, false }
	if got := wire(); strings.Contains(got, "uid") || strings.Contains(got, "gid") {
		t.Errorf("unknown owner must be absent: %s", got)
	}
}
