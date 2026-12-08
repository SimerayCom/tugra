import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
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
    expect(await run(svc)).toEqual({ blockers: [], warnings: [] });
  });

  it("another image that ships every extension passes; one that lacks pgvector blocks, naming it", async () => {
    expect(await run(make({ target: { output: tgt("sha256:bbb", ["vector", "pg_trgm", "plpgsql"]) } }).svc)).toEqual({ blockers: [], warnings: [] });
    const r = await run(make({ target: { output: tgt("sha256:bbb", ["pg_trgm", "plpgsql"]) } }).svc);
    expect(r.blockers).toEqual([{ code: "db_extension_unavailable", ref: "main", codes: ["vector"] }]);
  });

  it("a database with only plpgsql never touches the target", async () => {
    const { svc, calls } = make({ src: { output: "TUGRA_IMG sha256:aaa\n" } });
    expect(await run(svc)).toEqual({ blockers: [], warnings: [] });
    expect(calls).toEqual(["s1"]);
  });

  it("a local image is the same image on the target (it is carried): nothing is asked", async () => {
    const { svc, calls } = make();
    expect(await run(svc, [d({ image: "localhost/tugra-exact/database-abc:0123456789ab" })])).toEqual({ blockers: [], warnings: [] });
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
    expect(await run(make({ src: new AgentOfflineException() }).svc)).toEqual({ blockers: [], warnings: [] });
  });
});
