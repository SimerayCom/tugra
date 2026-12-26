package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCatalogOnlyComesFromTheServersOwnFileAndVariable(t *testing.T) {
	known := []string{"cleanup", "patch"}
	dir := t.TempDir()
	file := filepath.Join(dir, "agent-catalog-only")
	check := func(name, env, path, wantCaps, wantIgnored string) {
		t.Helper()
		caps, ignored := LoadCatalogOnly(env, path, known)
		if strings.Join(caps, ",") != wantCaps || strings.Join(ignored, ",") != wantIgnored {
			t.Fatalf("%s: %v, ignored %v", name, caps, ignored)
		}
	}
	check("nothing set: both forms run", "", file, "", "")
	check("variable", "Cleanup, deploy", file, "cleanup", "deploy")
	if err := os.WriteFile(file, []byte("# cleanup is catalog only\r\npatch # and updates\n\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	check("file, comments aside", "", file, "patch", "")
	check("both, once each", "patch cleanup", file, "patch,cleanup", "")
	check("a file that cannot be read is not taken for an absent one", "", dir, "cleanup,patch", "")
}
