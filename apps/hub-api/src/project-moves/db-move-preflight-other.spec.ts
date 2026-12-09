import { assessOtherDbMoves, imageTag, isDowngrade, mysqlProbeCommand, parseProbe, OtherDbPreflightService, redisProbeCommand, versionParts, type OtherDbFacts } from "./db-move-preflight-other";

const fact = (over: Partial<OtherDbFacts> & { probe?: OtherDbFacts["probe"] }): OtherDbFacts => ({ name: "db", engine: "MONGO", image: "mongo:7", configReplicaSet: null, probe: { version: "7.0.14" }, ...over });

describe("versions", () => {
  it("reads the numbers a version or an image tag starts with", () => {
    expect(versionParts("7.0.14")).toEqual([7, 0, 14]);
    expect(versionParts("11.4.2-MariaDB-ubu2404")).toEqual([11, 4, 2]);
    expect(versionParts("8-alpine")).toEqual([8]);
    expect(versionParts("latest")).toBeNull();
    expect(imageTag("mongo:7.0")).toBe("7.0");
    expect(imageTag("registry.example.com:5000/team/mongo:6")).toBe("6");
    expect(imageTag("eqalpha/keydb")).toBeNull();
  });

  it("a copy on an older server than the source is a downgrade; the same or a newer one is not; what cannot be read is not", () => {
    expect(isDowngrade("7.0.14", "mongo:6")).toBe(true);
    expect(isDowngrade("7.0.14", "mongo:7")).toBe(false);
    expect(isDowngrade("7.0.14", "mongo:7.0.12")).toBe(false); // a patch level older does not stop a dump from loading
    expect(isDowngrade("7.2.4", "redis:7.0")).toBe(true);
    expect(isDowngrade("8.4.13", "mysql:8.0")).toBe(true);
    expect(isDowngrade("8.0.36", "mysql:8")).toBe(false);
    expect(isDowngrade("11.4.2-MariaDB", "mariadb:10.11")).toBe(true);
    expect(isDowngrade("6.3.4", "eqalpha/keydb:latest")).toBe(false);
    expect(isDowngrade(null, "mongo:6")).toBe(false);
  });
});

describe("assessOtherDbMoves", () => {
  it("a one-member Mongo replica set stops the move until the owner accepts it, then it is a warning", () => {
    const rs = fact({ probe: { version: "7.0.14", replicaSet: { name: "rs0", members: 1, primary: true } } });
    expect(assessOtherDbMoves([rs], {})).toEqual({ blockers: [{ code: "db_replica_set", ref: "db" }], warnings: [] });
    expect(assessOtherDbMoves([rs], { mongoReplicaSet: true })).toEqual({ blockers: [], warnings: [{ code: "db_replica_set_single_node", ref: "db" }] });
  });

  it("r2 H2: a replica set with several members cannot be fenced, and no acknowledgement clears it", () => {
    const rs = fact({ probe: { version: "7.0.14", replicaSet: { name: "rs0", members: 3, primary: true } } });
    for (const acks of [{}, { mongoReplicaSet: true }]) expect(assessOtherDbMoves([rs], acks)).toEqual({ blockers: [{ code: "db_replica_set_members", ref: "db" }], warnings: [] });
    // members that could not be counted are not "one"
    const zero = fact({ probe: { version: "7.0.14", replicaSet: { name: "rs0", members: 0, primary: true } } });
    expect(assessOtherDbMoves([zero], { mongoReplicaSet: true }).blockers).toEqual([{ code: "db_replica_set_members", ref: "db" }]);
  });

  it("r2 H2: an account with SUPER (MariaDB has no super_read_only) is a writer the fence cannot stop; no acknowledgement clears it", () => {
    const my = fact({ engine: "MARIADB", image: "mariadb:11", probe: { version: "11.4.2-MariaDB", accountsReadable: true, privilegedWriters: 2 } });
    for (const acks of [{}, { mysqlOrphanDefiners: true }]) expect(assessOtherDbMoves([my], acks).blockers).toEqual([{ code: "db_privileged_writers", ref: "db" }]);
    expect(assessOtherDbMoves([{ ...my, probe: { version: "11.4.2-MariaDB", accountsReadable: true, privilegedWriters: 0 } }], {}).blockers).toEqual([]);
    expect(parseProbe("MARIADB", "TUGRA_PROBE version=11.4.2-MariaDB\nTUGRA_PROBE privileged=2\nTUGRA_PROBE accounts=ok\n")?.privilegedWriters).toBe(2);
    expect(parseProbe("MYSQL", "TUGRA_PROBE version=8.4.13\nTUGRA_PROBE accounts=ok\n")?.privilegedWriters).toBeNull(); // MySQL 8 fences privileged accounts itself
    expect(mysqlProbeCommand("c")).toContain("Super_priv = '\\''Y'\\''"); // the probe asks (shell-quoted inside sh -c)
  });

  it("a member that is not the primary is said too", () => {
    const sec = fact({ probe: { version: "7.0.14", replicaSet: { name: "rs0", members: 1, primary: false } } });
    expect(assessOtherDbMoves([sec], { mongoReplicaSet: true }).warnings).toEqual([{ code: "db_replica_set_single_node", ref: "db" }, { code: "db_source_secondary", ref: "db" }]);
  });

  it("a replica set that only the config declares (a node never initiated) counts as one node when probed, and cannot be counted without a probe", () => {
    expect(assessOtherDbMoves([fact({ configReplicaSet: "rs0" })], {}).blockers).toEqual([{ code: "db_replica_set", ref: "db" }]);
    const noProbe = assessOtherDbMoves([fact({ configReplicaSet: "rs0", probe: null })], { mongoReplicaSet: true });
    expect(noProbe.blockers).toEqual([{ code: "db_replica_set_members", ref: "db" }]);
    expect(noProbe.warnings).toEqual([{ code: "db_probe_unavailable", ref: "db" }]);
  });

  it("a standalone Mongo, and a SQL or Redis database, raise no replica-set finding", () => {
    expect(assessOtherDbMoves([fact({})], {})).toEqual({ blockers: [], warnings: [] });
    expect(assessOtherDbMoves([fact({ engine: "REDIS", image: "redis:7", probe: { version: "7.2.4" } })], {})).toEqual({ blockers: [], warnings: [] });
  });

  it("a copy that would run an older server than the source is a blocker", () => {
    expect(assessOtherDbMoves([fact({ image: "mongo:6" })], {}).blockers).toEqual([{ code: "db_version_downgrade", ref: "db" }]);
    expect(assessOtherDbMoves([fact({ engine: "REDIS", image: "redis:6", probe: { version: "7.2.4" } })], {}).blockers).toEqual([{ code: "db_version_downgrade", ref: "db" }]);
  });

  it("a probe that failed is a warning, never a pass without a word", () => {
    expect(assessOtherDbMoves([fact({ probe: null })], {}).warnings).toEqual([{ code: "db_probe_unavailable", ref: "db" }]);
  });

  it("MySQL / MariaDB: other schemas and unreadable accounts are said", () => {
    const my = fact({ engine: "MYSQL", image: "mysql:8", probe: { version: "8.4.13", extraSchemas: 2, accountsReadable: false } });
    const out = assessOtherDbMoves([my], {});
    expect(out.warnings).toEqual([{ code: "db_extra_schemas", ref: "db" }]);
    expect(out.blockers).toEqual([{ code: "db_accounts_unreadable", ref: "db" }]); // unreadable authorization state stops the move
    expect(assessOtherDbMoves([{ ...my, probe: { version: "8.4.13", extraSchemas: 0, accountsReadable: true } }], {})).toEqual({ blockers: [], warnings: [] });
  });

  it("MySQL / MariaDB: objects of a definer nobody has stop the move until the owner accepts the application login for them", () => {
    const my = fact({ engine: "MYSQL", image: "mysql:8", probe: { version: "8.4.13", orphanDefiners: 2, accountsReadable: true } });
    expect(assessOtherDbMoves([my], {})).toEqual({ blockers: [{ code: "db_definer_missing", ref: "db" }], warnings: [] });
    expect(assessOtherDbMoves([my], { mysqlOrphanDefiners: true })).toEqual({ blockers: [], warnings: [{ code: "db_definer_remapped", ref: "db" }] });
  });

  it("Redis / KeyDB: a server that cannot hold a write pause, or whose ACL cannot be read, stops the move", () => {
    const r = fact({ engine: "REDIS", image: "redis:6.0", probe: { version: "6.0.9", canFence: false, accountsReadable: false } });
    expect(assessOtherDbMoves([r], {}).blockers).toEqual([{ code: "db_accounts_unreadable", ref: "db" }, { code: "db_cannot_fence", ref: "db" }]);
  });
});

describe("the probes", () => {
  it("parse MySQL and Redis answers", () => {
    expect(parseProbe("MYSQL", "TUGRA_PROBE version=8.4.13\nTUGRA_PROBE schemas=1\nTUGRA_PROBE accounts=ok\nTUGRA_PROBE orphans=3\n")).toEqual({ version: "8.4.13", extraSchemas: 1, accountsReadable: true, orphanDefiners: 3, privilegedWriters: null });
    expect(parseProbe("MARIADB", "TUGRA_PROBE schemas=?\nTUGRA_PROBE accounts=no\n")).toEqual({ version: null, extraSchemas: null, accountsReadable: false, orphanDefiners: null, privilegedWriters: null });
    expect(parseProbe("REDIS", "TUGRA_PROBE version=7.2.4\nTUGRA_PROBE accounts=ok\nTUGRA_PROBE fence=ok\n")).toEqual({ version: "7.2.4", accountsReadable: true, canFence: true });
    expect(parseProbe("REDIS", "NOAUTH Authentication required.")).toBeNull();
  });

  it("read the root password from the container's own environment and carry no secret in the command", () => {
    const c = mysqlProbeCommand("tugra_db_src1");
    expect(c).toContain("MARIADB_ROOT_PASSWORD");
    expect(c).not.toMatch(/\s-p[^\s-]/);
    const r = redisProbeCommand("tugra_db_src1", "keydb-cli", "pw-secret");
    expect(r).toContain("keydb-cli");
    expect(r).toMatch(/^REDISCLI_AUTH='pw-secret' docker exec -e REDISCLI_AUTH /); // inherited from the environment, never an argument
  });
});

describe("OtherDbPreflightService", () => {
  const row = (over: Record<string, unknown>) => ({ id: "d1", name: "mongo", engine: "MONGO", image: "mongo:7", credentials: "enc", configFileEnc: null, ...over });
  function make(rows: unknown[], reply: { exitCode: number; output: string } | Error) {
    const prisma = { database: { findMany: jest.fn(async () => rows) } };
    const sendCommand = jest.fn(async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    });
    const crypto = { decrypt: jest.fn((t: string) => (t === "enc" ? JSON.stringify({ username: "root", password: "mongo-secret-pw", database: "admin" }) : "")) };
    return { svc: new OtherDbPreflightService(prisma as never, { sendCommand } as never, crypto as never), prisma, sendCommand };
  }

  it("probes a running Mongo on the source server and raises the replica-set blocker", async () => {
    const { svc, sendCommand, prisma } = make([row({})], { exitCode: 0, output: "TUGRA_MONGO 7.0.14 rs0 1 1 7.0\n" });
    const out = await svc.assess({ databaseIds: ["d1"], serverId: "s1", online: true, acknowledge: {} });
    expect(out.blockers).toEqual([{ code: "db_replica_set", ref: "mongo" }]);
    expect(sendCommand).toHaveBeenCalledWith("s1", expect.stringContaining("tugra_db_d1"), "backup", 30_000);
    expect((prisma.database.findMany.mock.calls as unknown as Array<[{ where: { status: string; serverId: string } }]>)[0][0].where).toMatchObject({ status: "RUNNING", serverId: "s1" });
  });

  it("an agent that fails or a probe that cannot be read gives a warning and the move can go on", async () => {
    expect((await make([row({})], new Error("agent offline")).svc.assess({ databaseIds: ["d1"], serverId: "s1", online: true, acknowledge: {} })).warnings).toEqual([{ code: "db_probe_unavailable", ref: "mongo" }]);
    expect((await make([row({})], { exitCode: 1, output: "x" }).svc.assess({ databaseIds: ["d1"], serverId: "s1", online: true, acknowledge: {} })).warnings).toEqual([{ code: "db_probe_unavailable", ref: "mongo" }]);
  });

  it("with an agent that is not online nothing is sent", async () => {
    const { svc, sendCommand } = make([row({})], { exitCode: 0, output: "" });
    const out = await svc.assess({ databaseIds: ["d1"], serverId: "s1", online: false, acknowledge: {} });
    expect(sendCommand).not.toHaveBeenCalled();
    expect(out.warnings).toEqual([{ code: "db_probe_unavailable", ref: "mongo" }]);
  });

  it("a replica set in the config of a database that cannot be probed is still found", async () => {
    const { svc } = make([row({ configFileEnc: "cfg" })], new Error("x"));
    (svc as unknown as { crypto: { decrypt: (t: string) => string } }).crypto.decrypt = (t: string) => (t === "enc" ? JSON.stringify({ username: "root", password: "p", database: "admin" }) : "replication:\n  replSetName: rs0\n");
    const out = await svc.assess({ databaseIds: ["d1"], serverId: "s1", online: true, acknowledge: {} });
    expect(out.blockers).toEqual([{ code: "db_replica_set_members", ref: "mongo" }]); // its members cannot be counted: never moved
  });
});
