import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkGrantSteps, type NetworkGrantRef } from "./network-grant-script";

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
        // the members of the network (the deploy reads them by a format that ranges over .Containers): FAKE_MEMBERS = "name name "
        'if [ "$1 $2" = "network inspect" ] && [[ "$4" == *Containers* ]]; then printf "%s" "$FAKE_MEMBERS"; exit 0; fi',
        'if [ "$1 $2" = "network inspect" ]; then',
        `  if [ -f "${dir}/created" ]; then cat "${dir}/created"; exit 0; fi`,
        '  if [ -z "$FAKE_NET_EXISTS" ]; then exit 1; fi',
        '  printf "%s" "$FAKE_NET"; exit 0',
        "fi",
        // the app's own container: FAKE_CTR = "<running>|<network> <network> " (absent = no such container)
        'if [ "$1" = "inspect" ] && [ "$4" = "tugra_app1" ]; then [ -n "$FAKE_CTR" ] || exit 1; printf "%s" "$FAKE_CTR"; exit 0; fi',
        // a compose project's running containers: FAKE_PS_<project> = ids; FAKE_CTR_<id> = "<network> <network> "
        'if [ "$1" = "ps" ]; then for a in "$@"; do case "$a" in label=com.docker.compose.project=*) v="FAKE_PS_${a#label=com.docker.compose.project=}"; printf "%s\\n" ${!v};; esac; done; exit 0; fi',
        'if [ "$1" = "inspect" ]; then v="FAKE_CTR_$4"; printf "%s" "${!v}"; exit 0; fi',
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
  const run = (grant: NetworkGrantRef, env: Record<string, string> = {}, holder?: { container?: string; composeProject?: string }) =>
    spawnSync("/bin/bash", ["-c", ["set -e", ...networkGrantSteps("svc-db", grant, holder), 'echo ATTACHED'].join("\n")], { env: { PATH: `${dir}:/usr/bin:/bin`, ...env }, encoding: "utf8" });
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

  // 10 Dec 2026: an app taken over from Coolify still joins the network Coolify made (no Tugra label at all). A legacy grant accepts it
  // only on Tugra's own record (a takeover/import item of THIS project is that Coolify resource), with the app's own running container on
  // it and nothing but this project's containers on it. Isolation between teams and projects is kept.
  describe("a legacy grant and a network Coolify made (no labels)", () => {
    const A = "cmx5w3h5m2x4iry0122pbzhrs"; // the deploying app
    const G = "cmx5w3hso2x7jry01y1lfucs8"; // its project's gotenberg (compose)
    const D = "cmx5w045v2tftry01inn45iz0"; // its project's database
    const adopted = { record: "takeover cmx5w3zv item service:x:t4kk", members: [`tugra_${A}`, `tugra_${A}-*`, `tugra_${A}__*`, `tugra_${G}`, `tugra_${G}-*`, `tugra_${G}__*`, `tugra_db_${D}`] };
    const own = { container: `tugra_${A}` };
    const legacyAdopted = { id: "g1", legacy: true, adopted };
    const env = (members: string, ctr = "true|tugra-net svc-db ") => ({ FAKE_NET_EXISTS: "1", FAKE_NET: "|", FAKE_MEMBERS: members, FAKE_CTR: ctr });
    // the fake answers `inspect` for "tugra_app1" only: point the holder at that name
    const holder = { container: "tugra_app1" };

    it("is attached with the record, the app's own running container on it and only this project's containers, and the log names the record", () => {
      const r = run(legacyAdopted, env(`tugra_${A} tugra_${G}-gotenberg-1 tugra_db_${D} `), holder);
      expect(r.stdout).toContain("was made by Coolify for this project (takeover cmx5w3zv item service:x:t4kk)");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("ATTACHED");
      expect(calls()).not.toContain("network create");
    });
    it("is refused when a container of another project or team is on it (only a count is said)", () => {
      const r = run(legacyAdopted, env(`tugra_${A} tugra_cmx7y3bjs2lfiv801sstwsuc4 `), holder);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("also holds 1 container(s) of another project or team");
      expect(r.stdout).not.toContain("cmx7y3bjs2lfiv801sstwsuc4");
      const coolifyLeft = run(legacyAdopted, env(`tugra_${A} coolify-db-xyz `), holder);
      expect(coolifyLeft.status).toBe(1);
    });
    it("is refused when the app's own container is not on it, is stopped, or does not exist", () => {
      for (const ctr of ["true|tugra-net ", "false|svc-db ", ""]) {
        const r = run(legacyAdopted, env(`tugra_${A} `, ctr), holder);
        expect(`${ctr}:${r.status}`).toBe(`${ctr}:1`);
        expect(r.stdout).toContain("this app's running container is not on it");
      }
    });
    it("is refused without Tugra's record, even when the app's container is on it and nobody else is", () => {
      const r = run({ id: "g1", legacy: true }, env(`tugra_${A} `), holder);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("no Tugra takeover or import record ties it to this project");
    });
    it("is refused for a grant that is not legacy, and for a network labeled for another grant", () => {
      expect(run({ id: "g1", legacy: false, adopted }, env(`tugra_${A} `), holder).status).toBe(1);
      expect(run(legacyAdopted, { ...env(`tugra_${A} `), FAKE_NET: "g2|true" }, holder).status).toBe(1);
      expect(run(legacyAdopted, { ...env(`tugra_${A} `), FAKE_NET: "|false" }, holder).status).toBe(1);
    });
    it("a compose app: accepted when a running container of ITS project is on it, refused when only another project's is", () => {
      const members = `tugra_${G}-gotenberg-1 `;
      const ok = run(legacyAdopted, { FAKE_NET_EXISTS: "1", FAKE_NET: "|", FAKE_MEMBERS: members, FAKE_PS_proj1: "c1", FAKE_CTR_c1: "proj1_default svc-db " }, { composeProject: "proj1" });
      expect(ok.status).toBe(0);
      const other = run(legacyAdopted, { FAKE_NET_EXISTS: "1", FAKE_NET: "|", FAKE_MEMBERS: members, FAKE_PS_proj1: "c1", FAKE_CTR_c1: "proj1_default " }, { composeProject: "proj1" });
      expect(other.status).toBe(1);
    });
    it("a holder, member pattern or record a shell must never see is refused or cleaned before any script exists", () => {
      expect(() => networkGrantSteps("svc-db", legacyAdopted, { container: "x; reboot" })).toThrow();
      expect(() => networkGrantSteps("svc-db", legacyAdopted, { composeProject: "a b" })).toThrow();
      expect(() => networkGrantSteps("svc-db", { id: "g1", legacy: true, adopted: { record: "r", members: ["*"] } }, own)).toThrow();
      expect(networkGrantSteps("svc-db", { id: "g1", legacy: true, adopted: { record: "x$(reboot)`id`", members: [] } }, own).join("\n")).not.toMatch(/\$\(reboot\)|`id`/);
    });
  });
});
