import { spawnSync } from "node:child_process";
import { mongoProbeCommand, parseMongoProbe } from "../backups/mongo-move";
import { assessOtherDbMoves, type OtherDbFacts } from "./db-move-preflight-other";

/**
 * Matrix row 19 against a REAL mongod: a one-member replica set (with auth, so with a key file) is recognised by the move's own probe, and the
 * preflight stops the move until the owner accepts that the copy becomes a standalone node; a standalone server passes. Runs only where
 * TUGRA_REAL_MONGO=1 and the mongo:7 image is present. Throwaway containers: --rm, tmpfs data, no volume.
 */
const have = process.env.TUGRA_REAL_MONGO === "1" && spawnSync("docker", ["image", "inspect", "mongo:7"]).status === 0;
const PW = "root-pw-19";
const text = (b: Buffer | string | null | undefined) => (b ? b.toString() : "");
const sh = (cmd: string) => spawnSync("sh", ["-c", cmd], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

(have ? describe : describe.skip)("a MongoDB replica set is recognised and stops the move until it is accepted (row 19, real mongod)", () => {
  jest.setTimeout(300_000);
  const rs = `tugra_db_r19rs${process.pid}`;
  const solo = `tugra_db_r19so${process.pid}`;
  const shell = (name: string, js: string) => sh(`docker exec ${name} mongosh --quiet --norc -u root -p ${PW} --authenticationDatabase admin --eval '${js.replaceAll("'", "'\\''")}'`);
  const waitReady = (name: string) => {
    for (let i = 0; i < 90; i++) {
      const r = shell(name, "db.runCommand({ping:1}).ok");
      if (r.status === 0 && text(r.stdout).trim() === "1") return;
      spawnSync("sleep", ["1"]);
    }
    throw new Error(`${name} did not come up`);
  };

  beforeAll(() => {
    // a replica set with auth needs a key file: made inside the container's own tmpfs, readable by mongod only
    const rsStart = sh(
      `docker run -d --rm --name ${rs} --tmpfs /data/db --tmpfs /data/configdb --tmpfs /keys -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD=${PW} --entrypoint bash mongo:7 -c 'openssl rand -base64 756 > /keys/k && chmod 400 /keys/k && chown 999:999 /keys/k && exec docker-entrypoint.sh mongod --replSet rs19 --keyFile /keys/k --bind_ip_all' >/dev/null`,
    );
    if (rsStart.status !== 0) throw new Error(`docker run failed: ${rsStart.stderr}`);
    const soloStart = sh(`docker run -d --rm --name ${solo} --tmpfs /data/db --tmpfs /data/configdb -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD=${PW} mongo:7 >/dev/null`);
    if (soloStart.status !== 0) throw new Error(`docker run failed: ${soloStart.stderr}`);
    waitReady(rs);
    waitReady(solo);
    shell(rs, `rs.initiate({_id:"rs19",members:[{_id:0,host:"localhost:27017"}]})`);
    for (let i = 0; i < 60 && text(shell(rs, "db.hello().isWritablePrimary").stdout).trim() !== "true"; i++) spawnSync("sleep", ["1"]);
  });

  afterAll(() => {
    for (const n of [rs, solo]) spawnSync("docker", ["rm", "-f", n]);
  });

  const facts = (name: string, probe: ReturnType<typeof parseMongoProbe>): OtherDbFacts => ({
    name,
    engine: "MONGO",
    image: "mongo:7",
    configReplicaSet: null,
    probe: probe ? { version: probe.version, fcv: probe.fcv, replicaSet: probe.replicaSet ? { name: probe.replicaSet, members: probe.members, primary: probe.primary } : null } : null,
  }) as unknown as OtherDbFacts;

  it("the probe names the set, its single member and that it is the primary; the preflight blocks until the owner accepts a standalone copy", () => {
    const r = sh(mongoProbeCommand(rs, "root", PW));
    const p = parseMongoProbe(r.stdout);
    expect(p).toMatchObject({ replicaSet: "rs19", members: 1, primary: true });
    const blocked = assessOtherDbMoves([facts(rs, p)], {});
    expect(blocked.blockers.map((b) => b.code)).toContain("db_replica_set");
    const accepted = assessOtherDbMoves([facts(rs, p)], { mongoReplicaSet: true });
    expect(accepted.blockers).toEqual([]);
    expect(accepted.warnings.map((w) => w.code)).toContain("db_replica_set_single_node");
  });

  it("a standalone server is no replica set and passes", () => {
    const p = parseMongoProbe(sh(mongoProbeCommand(solo, "root", PW)).stdout);
    expect(p).toMatchObject({ replicaSet: null });
    expect(assessOtherDbMoves([facts(solo, p)], {}).blockers).toEqual([]);
  });
});
