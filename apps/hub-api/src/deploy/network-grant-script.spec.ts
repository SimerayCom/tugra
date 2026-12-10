import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptedRecheck, networkGrantSteps, type NetworkGrantRef } from "./network-grant-script";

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
        // the network's label set (FAKE_NET_LABELS, default "{}") and its member ids (FAKE_MEMBER_IDS = "id id ")
        'if [ "$1 $2" = "network inspect" ] && [[ "$4" == *json* ]]; then L="${FAKE_NET_LABELS-}"; [ -n "$L" ] || L="{}"; printf "%s" "$L"; exit 0; fi',
        'if [ "$1 $2" = "network inspect" ] && [[ "$4" == *Containers* ]]; then printf "%s" "$FAKE_MEMBER_IDS"; exit 0; fi',
        // a member as Docker describes it: FAKE_M_<id> = "/<name>|<compose project>|<working dir>"
        'if [ "$1" = "inspect" ] && [[ "$3" == *compose.project* ]]; then v="FAKE_M_$4"; [ -n "${!v+x}" ] || exit 1; printf "%s" "${!v}"; exit 0; fi',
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

  // 10 Dec 2026: an app taken over from Coolify still joins the network Coolify made (no labels at all). A legacy grant accepts it only
  // on Tugra's own takeover record for THIS project, with the app's own running container on it and nothing on it but this project's
  // containers - judged by what Docker says about each member (compose labels Tugra set, or an exact Tugra name with no compose label).
  describe("a legacy grant and a network Coolify made (no labels)", () => {
    const A = "cmx5w3h5m2x4iry0122pbzhrs"; // the deploying app (docker-run)
    const G = "cmx5w3hso2x7jry01y1lfucs8"; // its project's gotenberg (compose)
    const D = "cmx5w045v2tftry01inn45iz0"; // its project's database
    const members = { apps: [A], composeApps: [G], dbs: [D] };
    const adopted = { record: "takeover cmx5w3zv item service:x:t4kk" };
    const legacyAdopted = { id: "g1", legacy: true, members, adopted };
    const holder = { container: "tugra_app1" }; // the fake answers the holder inspect for this name
    const own = `/tugra_${A}||`;
    const gotenberg = `/tugra_${G}-gotenberg-1|tugra_${G}|/etc/tugra/compose/${G}`;
    const env = (members: Record<string, string>, extra: Record<string, string> = {}) => ({
      FAKE_NET_EXISTS: "1",
      FAKE_NET: "|",
      FAKE_CTR: "true|tugra-net svc-db ",
      FAKE_MEMBER_IDS: Object.keys(members).join(" ") + " ",
      ...Object.fromEntries(Object.entries(members).map(([id, v]) => [`FAKE_M_${id}`, v])),
      ...extra,
    });

    it("is attached on the record, with the app's own running container on it and only this project's containers, and the log names the record", () => {
      const r = run(legacyAdopted, env({ m1: own, m2: gotenberg, m3: `/tugra_db_${D}||` }), holder);
      expect(r.stdout).toContain("was made by Coolify for this project (takeover cmx5w3zv item service:x:t4kk)");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("ATTACHED");
      expect(calls()).not.toContain("network create");
    });
    it("is refused when a container of another project or team is on it, without naming it", () => {
      const r = run(legacyAdopted, env({ m1: own, m2: "/tugra_cmx7y3bjs2lfiv801sstwsuc4||" }), holder);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("also holds a container of another project or team");
      expect(r.stdout).not.toContain("cmx7y3bjs2lfiv801sstwsuc4");
      expect(run(legacyAdopted, env({ m1: own, m2: "/coolify-db-xyz||" }), holder).status).toBe(1);
    });
    it("neither a name nor labels alone make a member ours: a foreign docker-run container with our compose labels baked into its image, a foreign compose container named like ours", () => {
      // named like this project's app or its gotenberg, but its compose project and working dir are another app's
      for (const fake of [`/tugra_cmxother0000000000000000|tugra_${G}|/etc/tugra/compose/${G}`, `/tugra_${A}|tugra_evil00000000000000000000|/etc/tugra/compose/evil00000000000000000000`, `/tugra_${G}-gotenberg-9|tugra_evil00000000000000000000|/etc/tugra/compose/evil00000000000000000000`, `/tugra_${G}-x-1|tugra_${G}|/home/someone`]) {
        const r = run(legacyAdopted, env({ m1: own, m2: fake }), holder);
        expect(`${fake}:${r.status}`).toBe(`${fake}:1`);
      }
    });
    it("a network Tugra made before grants (tugra.managed) is kept only while nothing of another project or team is on it", () => {
      const ok = run({ id: "g1", legacy: true, members }, { ...env({ m1: own, m2: gotenberg }), FAKE_NET: "|true" }, holder);
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain("predates grants (legacy)");
      const shared = run({ id: "g1", legacy: true, members }, { ...env({ m1: own, m2: "/tugra_cmxother0000000000000000||" }), FAKE_NET: "|true" }, holder);
      expect(shared.status).toBe(1);
      expect(shared.stdout).toContain("also holds a container of another project or team");
      // an admin-excused grant (no member list) keeps the old acceptance
      expect(run({ id: "excused", legacy: true }, { ...env({ m1: own, m2: "/tugra_cmxother0000000000000000||" }), FAKE_NET: "|true" }).status).toBe(0);
    });
    it("is refused when the network carries labels of another tool", () => {
      const r = run(legacyAdopted, env({ m1: own }, { FAKE_NET_LABELS: '{"com.example.owner":"x"}' }), holder);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("carries labels of another tool");
    });
    it("is refused when a member cannot be read", () => {
      const r = run(legacyAdopted, { ...env({ m1: own }), FAKE_MEMBER_IDS: "m1 ghost " }, holder);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("could not be read");
    });
    it("is refused when the app's own container is not on it, is stopped, or does not exist", () => {
      for (const ctr of ["true|tugra-net ", "false|svc-db ", ""]) {
        const r = run(legacyAdopted, env({ m1: own }, { FAKE_CTR: ctr }), holder);
        expect(`${ctr}:${r.status}`).toBe(`${ctr}:1`);
        expect(r.stdout).toContain("this app's running container is not on it");
      }
    });
    it("is refused without Tugra's record, even when the app's container is on it and nobody else is", () => {
      const r = run({ id: "g1", legacy: true, members }, env({ m1: own }), holder);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("no Tugra takeover record ties it to this project");
    });
    it("is refused for a grant that is not legacy, and for a network labeled for another grant", () => {
      expect(run({ id: "g1", legacy: false, members, adopted }, env({ m1: own }), holder).status).toBe(1);
      expect(run(legacyAdopted, { ...env({ m1: own }), FAKE_NET: "g2|true" }, holder).status).toBe(1);
      expect(run(legacyAdopted, { ...env({ m1: own }), FAKE_NET: "|false" }, holder).status).toBe(1);
    });
    it("the same check runs again right before the attach, and stops it when another project's container joined in between", () => {
      const script = (members: Record<string, string>) => ["set -e", ...networkGrantSteps("svc-db", legacyAdopted, holder), `${adoptedRecheck("svc-db")} && echo CONNECTED`].join("\n");
      const ok = spawnSync("/bin/bash", ["-c", script({})], { env: { PATH: `${dir}:/usr/bin:/bin`, ...env({ m1: own }) }, encoding: "utf8" });
      expect(ok.stdout).toContain("CONNECTED");
      // the network step saw only this project; by the time of the attach a foreign container is on it
      const later = ["set -e", ...networkGrantSteps("svc-db", legacyAdopted, holder), 'FAKE_MEMBER_IDS="m1 m9 "; export FAKE_MEMBER_IDS', `${adoptedRecheck("svc-db")} && echo CONNECTED`].join("\n");
      const bad = spawnSync("/bin/bash", ["-c", later], { env: { PATH: `${dir}:/usr/bin:/bin`, ...env({ m1: own }), FAKE_M_m9: "/intruder|other|/x" }, encoding: "utf8" });
      expect(bad.stdout).not.toContain("CONNECTED");
      expect(bad.stdout).toContain("changed before the attach");
    });
    it("a compose app as the deployer: accepted when a running container of ITS project is on it", () => {
      const ok = run(legacyAdopted, { ...env({ m2: gotenberg }), FAKE_PS_proj1: "c1", FAKE_CTR_c1: "proj1_default svc-db " }, { composeProject: "proj1" });
      expect(ok.status).toBe(0);
      const notOn = run(legacyAdopted, { ...env({ m2: gotenberg }), FAKE_PS_proj1: "c1", FAKE_CTR_c1: "proj1_default " }, { composeProject: "proj1" });
      expect(notOn.status).toBe(1);
    });
    it("a holder, id or record a shell must never see is refused or cleaned before any script exists", () => {
      expect(() => networkGrantSteps("svc-db", legacyAdopted, { container: "x; reboot" })).toThrow();
      expect(() => networkGrantSteps("svc-db", legacyAdopted, { composeProject: "a b" })).toThrow();
      expect(() => networkGrantSteps("svc-db", { id: "g1", legacy: true, members: { ...members, apps: ["*"] }, adopted }, holder)).toThrow();
      expect(networkGrantSteps("svc-db", { id: "g1", legacy: true, members, adopted: { record: "x$(reboot)`id`" } }, holder).join("\n")).not.toMatch(/\$\(reboot\)|`id`/);
    });
  });
});
