import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { DOCKER_ROOT, MOVE_STAGING_ROOT } from "../app-moves/app-move-scripts";
import { DbMovePreflightService, type PreflightDb } from "./db-move-preflight";

const d = (o: Partial<PreflightDb> = {}): PreflightDb => ({ id: "d1", name: "main", engine: "POSTGRES", status: "RUNNING", image: "pgvector/pgvector:pg16", ...o });
const h = (x: string): string => Buffer.from(x, "utf8").toString("hex");
const HASH = "a".repeat(32);

/** What the source cluster answers to the inspect protocol: its databases, and each one's extensions (name, version, schema). */
interface Cluster { dbs: Array<{ name: string; allowConn?: boolean; template?: boolean }>; exts: Record<string, Array<[string, string, string]>> }
const answer = (cmd: string, c: Cluster): string => {
  if (cmd.includes("TUGRA_DBTOTAL")) return `TUGRA_DBTOTAL ${c.dbs.length}\n${c.dbs.map((x) => `TUGRA_D ${h(x.name)} ${x.allowConn === false ? 0 : 1} ${x.template ? 1 : 0}`).join("\n")}\nTUGRA_END ${c.dbs.length}\n`;
  const m = /-d '([^']*)'/.exec(cmd);
  const e = (m && c.exts[m[1]]) || [];
  return `TUGRA_C ${HASH}\n${e.map(([n, v, s]) => `TUGRA_X ${h(n)} ${h(v)} ${h(s)}`).join("\n")}\nTUGRA_END ${e.length + 1}\n`;
};
const shipped = (...e: Array<[string, string, string?]>) => `TUGRA_IMG sha256:bbb\n${e.map(([n, v, s]) => `TUGRA_AVAIL ${n} ${v} ${s ?? "-"}`).join("\n")}\n`;
const VECTOR: Cluster = { dbs: [{ name: "app" }, { name: "postgres" }], exts: { app: [["plpgsql", "1.0", "pg_catalog"], ["vector", "0.7.0", "public"], ["pg_trgm", "1.6", "public"]] } };

function make(o: { cluster?: Cluster; src?: { exitCode?: number; output?: string } | Error; target?: { exitCode?: number; output: string } | Error; image?: string | null } = {}) {
  const calls: string[] = [];
  const reply = (r: { exitCode?: number; output?: string } | Error | undefined, fallback: string) => (r instanceof Error ? Promise.reject(r) : Promise.resolve({ exitCode: r?.exitCode ?? 0, output: r?.output ?? fallback }));
  const agentWs = {
    sendCommand: jest.fn(async (serverId: string, cmd: string) => {
      calls.push(serverId);
      return serverId === "s1" ? reply(o.src, answer(cmd, o.cluster ?? VECTOR)) : reply(o.target, shipped(["vector", "0.7.0"], ["pg_trgm", "1.6"]));
    }),
  };
  const prisma = { database: { findUnique: jest.fn(async () => ({ id: "d1", image: o.image === undefined ? "pgvector/pgvector:pg16" : o.image })) } };
  const runner = { toSpec: () => ({ id: "d1", engine: "POSTGRES", image: "x", port: 5432, credentials: { username: "tugra", password: "pw", database: "app" } }) };
  return { svc: new DbMovePreflightService(prisma as never, agentWs as never, runner as never), calls, agentWs };
}
const run = (svc: DbMovePreflightService, dbs: PreflightDb[] = [d()]) => svc.check({ dbs, sourceServerId: "s1", targetServerId: "s2" });

describe("DbMovePreflightService: extensions are checked by name, version and schema against the target's image", () => {
  it("an image that ships every extension at the installed version passes", async () => {
    expect(await run(make().svc)).toEqual({ blockers: [], warnings: [], dbPorts: [] });
  });

  it("an image without pgvector blocks, naming it", async () => {
    const r = await run(make({ target: { output: shipped(["pg_trgm", "1.6"]) } }).svc);
    expect(r.blockers).toEqual([{ code: "db_extension_unavailable", ref: "main", codes: ["vector"] }]);
  });

  it("an image that ships pgvector but at another default version blocks (a restore would install THAT version), naming installed and default", async () => {
    const r = await run(make({ target: { output: shipped(["vector", "0.8.0"], ["pg_trgm", "1.6"]) } }).svc);
    expect(r.blockers).toEqual([{ code: "db_extension_version_differs", ref: "main", codes: ["vector 0.7.0>0.8.0"] }]);
  });

  it("an extension that fixes its schema to another one blocks", async () => {
    const r = await run(make({ target: { output: shipped(["vector", "0.7.0", "extensions"], ["pg_trgm", "1.6"]) } }).svc);
    expect(r.blockers).toEqual([{ code: "db_extension_version_differs", ref: "main", codes: ["vector in public>extensions"] }]);
  });

  it("every database of the cluster counts, not only the main one", async () => {
    const c: Cluster = { dbs: [{ name: "app" }, { name: "crm" }], exts: { app: [], crm: [["postgis", "3.4.2", "public"]] } };
    const r = await run(make({ cluster: c, target: { output: shipped(["pg_trgm", "1.6"]) } }).svc);
    expect(r.blockers).toEqual([{ code: "db_extension_unavailable", ref: "main", codes: ["postgis"] }]);
  });

  it("a database that refuses connections cannot be inspected: it blocks, with its name", async () => {
    const c: Cluster = { dbs: [{ name: "app" }, { name: "sealed", allowConn: false }], exts: { app: [] } };
    const r = await run(make({ cluster: c }).svc);
    expect(r.blockers).toEqual([{ code: "db_not_inspectable", ref: "main", codes: ["sealed"] }]);
  });

  it("a template database somebody made blocks, with its name (a backup would not carry it); the server's own two do not", async () => {
    const c: Cluster = { dbs: [{ name: "app" }, { name: "template0", allowConn: false, template: true }, { name: "template1", template: true }, { name: "tpl_customers", template: true }], exts: { app: [] } };
    const r = await run(make({ cluster: c }).svc);
    expect(r.blockers).toEqual([{ code: "db_template_database", ref: "main", codes: ["tpl_customers"] }]);
    const own: Cluster = { dbs: [{ name: "app" }, { name: "template0", allowConn: false, template: true }, { name: "template1", template: true }], exts: { app: [] } };
    expect((await run(make({ cluster: own }).svc)).blockers).toEqual([]);
  });

  it("a database with only plpgsql never touches the target", async () => {
    const { svc, calls } = make({ cluster: { dbs: [{ name: "app" }], exts: { app: [["plpgsql", "1.0", "pg_catalog"]] } } });
    expect(await run(svc)).toEqual({ blockers: [], warnings: [], dbPorts: [] });
    expect(calls.every((c) => c === "s1")).toBe(true);
  });

  it("a local image is the same image on the target (it is carried): the target is not asked", async () => {
    const { svc, calls } = make();
    expect(await run(svc, [d({ image: "localhost/tugra-exact/database-abc:0123456789ab" })])).toEqual({ blockers: [], warnings: [], dbPorts: [] });
    expect(calls.every((c) => c === "s1")).toBe(true);
  });

  it("other engines and databases that are not running are left alone", async () => {
    const { svc, calls } = make();
    await run(svc, [d({ engine: "MYSQL" }), d({ status: "NEW" })]);
    expect(calls).toEqual([]);
  });

  it("a probe that gives no answer, or an unreadable reply, is said as 'unverified', never a silent pass and never a block", async () => {
    expect((await run(make({ src: { exitCode: 3, output: "" } }).svc)).warnings).toEqual([{ code: "db_extensions_unverified", ref: "main" }]);
    expect((await run(make({ src: { output: "TUGRA_DBTOTAL 1\nTUGRA_D zz 1 0\nTUGRA_END 1\n" } }).svc)).warnings).toEqual([{ code: "db_extensions_unverified", ref: "main" }]);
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
        return { exitCode: 0, output: "" };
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
