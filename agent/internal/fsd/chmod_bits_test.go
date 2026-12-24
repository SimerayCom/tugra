package fsd

import (
	"context"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// "00775" removes the special bits on purpose; "0775" keeps them.
func TestChmodFiveDigitModeRemovesSpecialBits(t *testing.T) {
	root := t.TempDir()
	d := filepath.Join(root, "shared")
	if err := os.Mkdir(d, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(d, 0o755|fs.ModeSetgid|fs.ModeSticky); err != nil {
		t.Skipf("cannot set special bits here: %v", err)
	}
	if code, out, errOut := cli(t, root, "", "chmod", "--path=shared", "--mode=0775"); code != 0 {
		t.Fatalf("keep: %d %q %q", code, out, errOut)
	}
	if fi, _ := os.Stat(d); fi.Mode()&(fs.ModeSetgid|fs.ModeSticky) != fs.ModeSetgid|fs.ModeSticky {
		t.Fatalf("lost the special bits: %v", fi.Mode())
	}
	if code, out, errOut := cli(t, root, "", "chmod", "--path=shared", "--mode=00750"); code != 0 {
		t.Fatalf("remove: %d %q %q", code, out, errOut)
	}
	if fi, _ := os.Stat(d); fi.Mode()&(fs.ModeSetuid|fs.ModeSetgid|fs.ModeSticky) != 0 || fi.Mode().Perm() != 0o750 {
		t.Fatalf("mode %v", fi.Mode())
	}
	// the form belongs to chmod only, and never carries a special bit of its own
	for _, args := range [][]string{{"mkdir", "--path=n", "--mode=00755"}, {"chmod", "--path=shared", "--mode=02755"}, {"chmod", "--path=shared", "--mode=004755"}} {
		if code, _, _ := cli(t, root, "", args...); code == 0 {
			t.Errorf("%v accepted", args)
		}
	}
}

// The chmod helper has no CAP_FSETID, so it must join a setgid entry's group or the kernel drops the bit.
func TestLaunch2ChmodJoinsTheGroupOfASetgidEntry(t *testing.T) {
	orig := runHelper2
	t.Cleanup(func() { runHelper2 = orig })
	stat := ""
	var chmods [][]string
	runHelper2 = func(_ context.Context, args []string, _ io.Reader, out io.Writer) (string, error) {
		if slices.Contains(args, "stat") {
			_, _ = io.WriteString(out, stat)
			return "", nil
		}
		chmods = append(chmods, args)
		_, _ = io.WriteString(out, "{}")
		return "", nil
	}
	cases := []struct {
		name, stat, mode, group string
	}{
		{"setgid dir", `{"stat":{"mode":"2775","gid":1000}}`, "0775", "1000"},
		{"root group", `{"stat":{"mode":"2775","gid":0}}`, "0775", ""},
		{"no setgid", `{"stat":{"mode":"1775","gid":1000}}`, "0775", ""},
		{"removed on purpose", `{"stat":{"mode":"2775","gid":1000}}`, "00775", ""},
	}
	for _, c := range cases {
		stat, chmods = c.stat, nil
		if _, err := Launch2(context.Background(), "img:1", "vol_a", Req2{Op: "chmod", Path: "d", Mode: c.mode}, nil, nil); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if len(chmods) != 1 {
			t.Fatalf("%s: %d chmod runs", c.name, len(chmods))
		}
		got := ""
		if i := slices.Index(chmods[0], "--group-add"); i >= 0 {
			got = chmods[0][i+1]
		}
		if got != c.group || slices.Contains(chmods[0], "FSETID") {
			t.Errorf("%s: group %q want %q in %v", c.name, got, c.group, chmods[0])
		}
	}
}
