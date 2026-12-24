package ctrfs

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func ownerTar(t *testing.T, hs ...*tar.Header) []byte {
	t.Helper()
	var b bytes.Buffer
	tw := tar.NewWriter(&b)
	for _, h := range hs {
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
	}
	_ = tw.Close()
	return b.Bytes()
}

func listWire(t *testing.T, tarball []byte) map[string]map[string]any {
	t.Helper()
	f := &fakeDocker{handler: func(call) reply { return reply{stdout: tarball} }}
	f.install(t)
	es, _, err := List(bg, "tugra_a", "/app")
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(es)
	if err != nil {
		t.Fatal(err)
	}
	var list []map[string]any
	if err := json.Unmarshal(b, &list); err != nil {
		t.Fatal(err)
	}
	out := map[string]map[string]any{}
	for _, e := range list {
		out[e["name"].(string)] = e
	}
	return out
}

func TestListCarriesOwnerAndSpecialBits(t *testing.T) {
	got := listWire(t, ownerTar(t,
		&tar.Header{Name: "app/", Typeflag: tar.TypeDir, Mode: 0o755},
		&tar.Header{Name: "app/root", Typeflag: tar.TypeReg, Mode: 0o4755},
		&tar.Header{Name: "app/up/", Typeflag: tar.TypeDir, Mode: 0o3775, Uid: 1000, Gid: 33, Uname: "node", Gname: "www-data"},
		&tar.Header{Name: "app/bad", Typeflag: tar.TypeReg, Mode: 0o100600, Uid: 7, Gid: 7, Uname: "ro\x1bot\u202e\n", Gname: strings.Repeat("g", 65)},
	))
	if e := got["root"]; e["uid"] != float64(0) || e["gid"] != float64(0) || e["perm"] != "4755" {
		t.Errorf("uid 0 must be on the wire: %v", e)
	}
	if e := got["root"]; e["uname"] != nil || e["gname"] != nil {
		t.Errorf("no name in the header, none on the wire: %v", e)
	}
	if e := got["up"]; e["uid"] != float64(1000) || e["gid"] != float64(33) || e["uname"] != "node" || e["gname"] != "www-data" || e["perm"] != "3775" {
		t.Errorf("up: %v", e)
	}
	if e := got["bad"]; e["uname"] != "root" || e["gname"] != nil || e["perm"] != "0600" {
		t.Errorf("untrusted names: %v", e)
	}
}

func TestStatCleansOwnerNames(t *testing.T) {
	tarball := ownerTar(t, &tar.Header{Name: "f", Typeflag: tar.TypeReg, Mode: 0o644, Uname: "a\x07b", Gname: strings.Repeat("g", 65)})
	f := &fakeDocker{handler: func(call) reply { return reply{stdout: tarball} }}
	f.install(t)
	st, err := Stat(bg, "tugra_a", "/app/f")
	if err != nil {
		t.Fatal(err)
	}
	if st.Uname != "ab" || st.Gname != "" {
		t.Errorf("%q %q", st.Uname, st.Gname)
	}
}
