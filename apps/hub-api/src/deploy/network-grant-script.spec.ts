import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkGrantSteps } from "./network-grant-script";

// REAL bash and a fake `docker`: the network is created with the grant label, and an existing network is joined only when it
// carries that label (or, for a legacy grant, the old tugra.managed label alone).
describe("networkGrantSteps (real bash, fake docker)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-net-"));
    // FAKE_NET = "<grant label>|<managed label>" of the existing network ("" = it does not exist)
    writeFileSync(
      join(dir, "docker"),
      [
        "#!/bin/bash",
        `echo "$@" >> "${dir}/calls"`,
        'if [ "$1 $2" = "network inspect" ]; then',
        `  if [ -f "${dir}/created" ]; then cat "${dir}/created"; exit 0; fi`,
        '  if [ -z "$FAKE_NET_EXISTS" ]; then exit 1; fi',
        '  printf "%s" "$FAKE_NET"; exit 0',
        "fi",
        'if [ "$1 $2" = "network create" ]; then',
        `  for a in "$@"; do case "$a" in tugra.net.grant=*) printf "%s|true" "\${a#tugra.net.grant=}" > "${dir}/created";; esac; done`,
        "  exit 0",
        "fi",
        "exit 0",
      ].join("\n") + "\n",
    );
    chmodSync(join(dir, "docker"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (grant: { id: string; legacy: boolean }, env: Record<string, string> = {}) =>
    spawnSync("/bin/bash", ["-c", ["set -e", ...networkGrantSteps("svc-db", grant), 'echo ATTACHED'].join("\n")], { env: { PATH: `${dir}:/usr/bin:/bin`, ...env }, encoding: "utf8" });
  const calls = () => {
    try {
      return readFileSync(join(dir, "calls"), "utf8");
    } catch {
      return "";
    }
  };

  it("creates a missing network with the grant label and attaches", () => {
    const r = run({ id: "g1", legacy: false });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("ATTACHED");
    expect(calls()).toContain("network create --label tugra.managed=true --label tugra.net.grant=g1 svc-db");
  });

  it("joins an existing network that carries THIS grant's label, creating nothing", () => {
    const r = run({ id: "g1", legacy: false }, { FAKE_NET_EXISTS: "1", FAKE_NET: "g1|true" });
    expect(r.status).toBe(0);
    expect(calls()).not.toContain("network create");
  });

  it("refuses a network of the same name that carries another grant, no label, or only the managed label", () => {
    for (const net of ["g2|true", "|true", "|", "g1x|true", "|false"]) {
      const r = run({ id: "g1", legacy: false }, { FAKE_NET_EXISTS: "1", FAKE_NET: net });
      expect(`${net}:${r.status}`).toBe(`${net}:1`);
      expect(r.stdout).toContain("is not this project's granted network");
      expect(r.stdout).not.toContain("ATTACHED");
    }
  });

  it("a LEGACY grant also accepts the old unlabeled tugra.managed network, and nothing made by hand", () => {
    const ok = run({ id: "g1", legacy: true }, { FAKE_NET_EXISTS: "1", FAKE_NET: "|true" });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("predates grants");
    for (const net of ["|", "|false", "g2|true"]) {
      expect(run({ id: "g1", legacy: true }, { FAKE_NET_EXISTS: "1", FAKE_NET: net }).status).toBe(1);
    }
  });
});
