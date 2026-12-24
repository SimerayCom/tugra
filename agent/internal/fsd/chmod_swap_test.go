package fsd

import (
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

// An entry swapped between the check and the open must not receive the bits, or be changed at all.
func TestChmodKeepingRefusesASwappedEntry(t *testing.T) {
	dir := t.TempDir()
	for _, n := range []string{"seen", "other"} {
		if err := os.WriteFile(filepath.Join(dir, n), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	seen, err := root.Lstat("seen")
	if err != nil {
		t.Fatal(err)
	}
	wantCode(t, chmodKeeping(root, "other", seen, 0o777), CodeChanged)
	if fi, _ := os.Stat(filepath.Join(dir, "other")); fi.Mode()&specialBits != 0 || fi.Mode().Perm() != fs.FileMode(0o600) {
		t.Fatalf("mode %v", fi.Mode())
	}
}
