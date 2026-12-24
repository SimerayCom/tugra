package ctrfs

import (
	"archive/tar"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestStatReportsSpecialBits(t *testing.T) {
	newExec(t, map[string]ent{"/app/d": {typ: tar.TypeDir, mode: 0o3775}})
	st, err := Stat(bg, "tugra_a", "/app/d")
	if err != nil || st.Mode != "3775" {
		t.Fatalf("%+v %v", st, err)
	}
}

// The argv built for an entry with special bits is run by the real chmod on a real file: the bits stay, the rwx bits
// are exactly the requested ones, and an entry without special bits never gains one.
func TestExecOpChmodKeepsSpecialBitsUnderARealChmod(t *testing.T) {
	const special = fs.ModeSetuid | fs.ModeSetgid | fs.ModeSticky
	for _, c := range []struct {
		have fs.FileMode
		tar  int64
		mode string
		want fs.FileMode
	}{
		{fs.ModeSetuid | fs.ModeSetgid, 0o6755, "0750", fs.ModeSetuid | fs.ModeSetgid | 0o750},
		{fs.ModeSetgid, 0o2775, "0604", fs.ModeSetgid | 0o604},
		{fs.ModeSetuid, 0o4700, "0000", fs.ModeSetuid},
		{fs.ModeSetgid, 0o2000, "0777", fs.ModeSetgid | 0o777},
		{fs.ModeSetgid, 0o2775, "00775", 0o775},
	} {
		w, _ := newExec(t, map[string]ent{"/app/f": {typ: tar.TypeReg, body: "x", mode: c.tar}})
		if err := ExecOp(bg, "tugra_a", "chmod", "/app/f", "", c.mode, false); err != nil {
			t.Fatalf("%s: %v", c.mode, err)
		}
		args := w.execs[0].args
		spec := args[len(args)-3]
		p := filepath.Join(t.TempDir(), "f")
		if err := os.WriteFile(p, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(p, c.have|0o700); err != nil {
			t.Skipf("cannot set special bits here: %v", err)
		}
		// no "--" here: BSD chmod takes it as a file name after the mode
		if out, err := exec.Command("chmod", spec, p).CombinedOutput(); err != nil {
			t.Fatalf("chmod %s: %v %s", spec, err, out)
		}
		fi, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		if got := fi.Mode() & (special | fs.ModePerm); got != c.want {
			t.Errorf("%s over %o (argv %q): %v want %v", c.mode, c.tar, spec, got, c.want)
		}
	}
}

func TestExecOpChmodSpecialBitsOnlyDockerExecCanSee(t *testing.T) {
	w, _ := newExec(t, map[string]ent{})
	w.probe = func(flag, p string) reply {
		if flag == "-e" || flag == "-k" {
			return reply{}
		}
		return reply{err: exitErr{1}}
	}
	if err := ExecOp(bg, "tugra_a", "chmod", "/scratch/d", "", "0750", false); err != nil {
		t.Fatal(err)
	}
	if got := w.execs[0].args[5]; got != "u+rwx,g+rx,g-w,o-rwx" {
		t.Fatalf("argv %v", w.execs[0].args)
	}
}
