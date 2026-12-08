import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { DOCKER_ROOT, MOVE_STAGING_ROOT } from "../app-moves/app-move-scripts";
import { DbMovePreflightService, type PreflightDb } from "./db-move-preflight";

const d = (o: Partial<PreflightDb> = {}): PreflightDb => ({ id: "d1", name: "main", engine: "POSTGRES", status: "RUNNING", image: "pgvector/pgvector:pg16", ...o });
const SRC_OUT = "TUGRA_IMG sha256:aaa\nTUGRA_EXT app vector 0.7.0 public\nTUGRA_EXT app pg_trgm 1.6 public\n";
const tgt = (id: string, avail: string[]) => `TUGRA_IMG ${id}\n${avail.map((a) => `TUGRA_AVAIL ${a}`).join("\n")}\n`;

function make(o: { src?: { exitCode?: number; output: string } | Error; target?: { exitCode?: number; output: string } | Error; image?: string | null } = {}) {
  const calls: string[] = [];
  const reply = (r: { exitCode?: number; output: string } | Error | undefined) => (r instanceof Error ? Promise.reject(r) : Promise.resolve({ exitCode: r?.exitCode ?? 0, output: r?.output ?? "" }));
  const agentWs = {
    sendCommand: jest.fn(async (serverId: string) => {
      calls.push(serverId);
      return serverId === "s1" ? reply(o.src ?? { output: SRC_OUT }) : reply(o.target ?? { output: tgt("sha256:aaa", []) });
    }),
  };
  const prisma = { database: { findUnique: jest.fn(async () => ({ id: "d1", image: o.image === undefined ? "pgvector/pgvector:pg16" : o.image })) } };
  const runner = { toSpec: () => ({ id: "d1", engine: "POSTGRES", image: "x", port: 5432, credentials: { username: "tugra", password: "pw", database: "app" } }) };
  return { svc: new DbMovePreflightService(prisma as never, agentWs as never, runner as never), calls, agentWs };
}
const run = (svc: DbMovePreflightService, dbs: PreflightDb[] = [d()]) => svc.check({ dbs, sourceServerId: "s1", targetServerId: "s2" });

describe("DbMovePreflightService: extensions", () => {
  it("the same image on the target: the extensions are there by construction", async () => {
    const { svc } = make();
    expect(await run(svc)).toEqual({ blockers: [], warnings: [], dbPorts: [] });
  });

  it("another image that ships every extension passes; one that lacks pgvector blocks, naming it", async () => {
    expect(await run(make({ target: { output: tgt("sha256:bbb", ["vector", "pg_trgm", "plpgsql"]) } }).svc)).toEqual({ blockers: [], warnings: [], dbPorts: [] });
    const r = await run(make({ target: { output: tgt("sha256:bbb", ["pg_trgm", "plpgsql"]) } }).svc);
    expect(r.blockers).toEqual([{ code: "db_extension_unavailable", ref: "main", codes: ["vector"] }]);
  });

  it("a database with only plpgsql never touches the target", async () => {
    const { svc, calls } = make({ src: { output: "TUGRA_IMG sha256:aaa\n" } });
    expect(await run(svc)).toEqual({ blockers: [], warnings: [], dbPorts: [] });
    expect(calls).toEqual(["s1"]);
  });

  it("a local image is the same image on the target (it is carried): nothing is asked", async () => {
    const { svc, calls } = make();
    expect(await run(svc, [d({ image: "localhost/tugra-exact/database-abc:0123456789ab" })])).toEqual({ blockers: [], warnings: [], dbPorts: [] });
    expect(calls).toEqual([]);
  });

  it("other engines and databases that are not running are left alone", async () => {
    const { svc, calls } = make();
    await run(svc, [d({ engine: "MYSQL" }), d({ status: "NEW" })]);
    expect(calls).toEqual([]);
  });

  it("a probe that gives no answer is said as 'unverified', never a silent pass and never a block", async () => {
    expect((await run(make({ src: { exitCode: 3, output: "" } }).svc)).warnings).toEqual([{ code: "db_extensions_unverified", ref: "main" }]);
    expect((await run(make({ target: { exitCode: 5, output: "" } }).svc)).warnings).toEqual([{ code: "db_extensions_unverified", ref: "main" }]);
    expect((await run(make({ target: new Error("boom") }).svc)).warnings).toEqual([{ code: "db_extensions_unverified", ref: "main" }]);
    expect((await run(make({ image: null }).svc)).warnings).toEqual([{ code: "db_extensions_unverified", ref: "main" }]);
  });

  it("an offline agent adds nothing (it is a blocker of its own)", async () => {
    expect(await run(make({ src: new AgentOfflineException() }).svc)).toEqual({ blockers: [], warnings: [], dbPorts: [] });
  });
});

describe("DbMovePreflightService: published host ports", () => {
  const probe = (ports: number[]) =>
    [`TUGRA_DF ${DOCKER_ROOT} 1000 1`, `TUGRA_DF ${MOVE_STAGING_ROOT} 1000 1`, ...["curl", "split", "sha256sum", "gzip", "helper"].map((t) => `TUGRA_TOOL ${t} 1`), ...ports.map((p) => `TUGRA_PORT ${p}`), "TUGRA_PROBE_END"].join("\n");
  function make(o: { listening?: number[] | Error | "unreadable"; targetApps?: Array<Record<string, unknown>>; targetDbs?: Array<{ hostPort: number | null }>; moving?: Array<Record<string, unknown>> } = {}) {
    const agentWs = {
      sendCommand: jest.fn(async (serverId: string, cmd: string) => {
        if (cmd.includes("TUGRA_DF")) {
          if (o.listening instanceof Error) throw o.listening;
          return o.listening === "unreadable" ? { exitCode: 1, output: "" } : { exitCode: 0, output: probe(o.listening ?? []) };
        }
        return { exitCode: 0, output: SRC_OUT };
      }),
    };
    const prisma = {
      database: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => o.targetDbs ?? []) },
      application: { findMany: jest.fn(async ({ where }: { where: { serverId?: string; id?: unknown } }) => (where.serverId ? (o.targetApps ?? []) : (o.moving ?? []))) },
    };
    return { svc: new DbMovePreflightService(prisma as never, agentWs as never, { toSpec: () => ({}) } as never), agentWs, prisma };
  }
  const pub = (o: Partial<PreflightDb> = {}): PreflightDb => ({ ...d({ engine: "MYSQL" }), hostPort: 5432, ...o });
  const go = (svc: DbMovePreflightService, dbs: PreflightDb[], choices: Record<string, never> | Record<string, { mode: string; port?: number }> = {}) =>
    svc.check({ dbs, sourceServerId: "s1", targetServerId: "s2", appIds: ["a1"], choices: choices as never });

  it("a free port is kept and said so; a database with no published port is not asked about", async () => {
    const { svc } = make();
    const r = await go(svc, [pub(), pub({ id: "d2", name: "cache", hostPort: null })]);
    expect(r.blockers).toEqual([]);
    expect(r.warnings).toEqual([{ code: "db_port_kept", ref: "main" }]);
    expect(r.dbPorts).toEqual([expect.objectContaining({ databaseId: "d1", port: 5432, conflict: false, final: 5432 })]);
  });

  it("a port that something listens on at the target (unknown to Tugra) is a conflict, with a free port to suggest", async () => {
    const r = await go(make({ listening: [22, 5432] }).svc, [pub()]);
    expect(r.blockers).toEqual([{ code: "db_port_conflict", ref: "main", codes: ["5432"] }]);
    expect(r.dbPorts[0]).toMatchObject({ conflict: true, suggestedPort: 20000 });
  });

  it("so is a port another database or an app of the target publishes (Tugra's own records)", async () => {
    expect((await go(make({ targetDbs: [{ hostPort: 5432 }] }).svc, [pub()])).blockers).toHaveLength(1);
    expect((await go(make({ targetApps: [{ id: "x", hostPort: null, portMappings: [{ hostPort: 5432 }], extraPorts: [] }] }).svc, [pub()])).blockers).toHaveLength(1);
  });

  it("and an app of the project that moves along and publishes the same port", async () => {
    const r = await go(make({ moving: [{ id: "a1", hostPort: 5432, portMappings: [], extraPorts: [] }] }).svc, [pub()]);
    expect(r.blockers).toEqual([{ code: "db_port_conflict", ref: "main", codes: ["5432"] }]);
  });

  it("the owner's choice settles it: another free port, or internal only; nothing else changes the port", async () => {
    const t = make({ listening: [5432] });
    const other = await go(t.svc, [pub()], { d1: { mode: "port", port: 20003 } });
    expect(other.blockers).toEqual([]);
    expect(other.dbPorts[0]).toMatchObject({ final: 20003, choice: "port" });
    expect(other.warnings).toEqual([{ code: "db_port_changed", ref: "main" }]);
    const internal = await go(t.svc, [pub()], { d1: { mode: "internal" } });
    expect(internal.dbPorts[0]).toMatchObject({ final: null, choice: "internal" });
    expect(internal.warnings).toEqual([{ code: "db_port_internal", ref: "main" }]);
  });

  it("a chosen port that is taken too is refused", async () => {
    const r = await go(make({ listening: [5432, 20003] }).svc, [pub()], { d1: { mode: "port", port: 20003 } });
    expect(r.blockers).toEqual([{ code: "db_port_invalid", ref: "main", codes: ["20003"] }]);
  });

  it("a target whose listening ports cannot be read is said, and Tugra's own records still count", async () => {
    for (const listening of ["unreadable" as const, new Error("boom")]) {
      const r = await go(make({ listening, targetDbs: [{ hostPort: 5432 }] }).svc, [pub()]);
      expect(r.warnings).toContainEqual({ code: "db_ports_unverified" });
      expect(r.blockers).toHaveLength(1);
    }
  });

  it("a never-deployed database that publishes a port is judged too", async () => {
    const r = await go(make({ listening: [5432] }).svc, [pub({ status: "NEW" })]);
    expect(r.blockers).toEqual([{ code: "db_port_conflict", ref: "main", codes: ["5432"] }]);
  });
});
