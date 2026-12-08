import { statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DbSpec } from "../databases/database-script";
import { checkClusterConsistency, type RunDeps } from "./db-consistency-run";
import { FENCE_TAG, fenceLines, isFenced, isUnfenced, unfenceLines } from "./pg-fence-script";
import { describePg } from "./testing/pg-lab";

const spec = (id: string): DbSpec => ({ id, engine: "POSTGRES", image: "postgres:16-alpine", port: 5432, credentials: { username: "tugra", password: "pw-never-printed", database: "app" } });

describePg("the write fence against a real Postgres that clients reach over TCP", (lab) => {
  const tcp = (c: string, sql: string): { status: number | null; out: string } => {
    const r = lab().bash(`psql -X -q -At -h 127.0.0.1 -p ${lab().portOf(c)} -U tugra -d app -c ${JSON.stringify(sql)} 2>&1`);
    return { status: r.status, out: r.stdout };
  };
  const rows = (c: string, t = "w"): number => Number(lab().sql(c, "app", `select count(*) from ${t}`).trim());
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Two kinds of outside writer: one that keeps its session open, one that reconnects for every row. */
  const writers = (c: string) => {
    const p = lab().portOf(c);
    const keep = lab().spawnBackground(`printf 'insert into w default values\\n\\\\watch 0.05\\n' | psql -X -q -h 127.0.0.1 -p ${p} -U tugra -d app`);
    const hop = lab().spawnBackground(`while true; do psql -X -q -h 127.0.0.1 -p ${p} -U tugra -d app -c 'insert into w default values' 2>/dev/null; sleep 0.05; done`);
    return { stop: () => { keep.stop(); hop.stop(); } };
  };

  beforeAll(() => {
    lab().start("tugra_db_fa", { tcp: true });
    lab().sql("tugra_db_fa", "app", "create table w(id serial primary key, at timestamptz default now())");
  }, 60_000);

  it("a client outside the project that keeps writing is refused and its open session is ended, until the fence is lifted", async () => {
    const w = writers("tugra_db_fa");
    try {
      await wait(1500);
      expect(rows("tugra_db_fa")).toBeGreaterThan(5); // both writers are getting rows in
      const r = lab().bash(fenceLines(spec("fa")).join("\n"));
      expect(isFenced(r.stdout)).toBe(true);
      expect(r.status).toBe(0);
      const at = rows("tugra_db_fa");
      await wait(1500);
      expect(rows("tugra_db_fa")).toBe(at); // nothing commits any more
      const refused = tcp("tugra_db_fa", "insert into w default values");
      expect(refused.status).not.toBe(0);
      expect(refused.out).toMatch(/reject/i);
      // the platform's own path (the container's unix socket) is untouched: the dump and the comparison still read, and could write
      expect(lab().sql("tugra_db_fa", "app", "select count(*) from w").trim()).toBe(String(at));

      const u = lab().bash(unfenceLines(spec("fa")).join("\n"));
      expect(isUnfenced(u.stdout)).toBe(true);
      await wait(1500);
      expect(rows("tugra_db_fa")).toBeGreaterThan(at); // the reconnecting writer is back
    } finally {
      w.stop();
    }
  }, 60_000);

  it("the comparison of a fenced source holds while an outside writer keeps trying, and fails without the fence", async () => {
    lab().start("tugra_db_fs", { tcp: true });
    lab().sql("tugra_db_fs", "app", "create table w(id serial primary key, at timestamptz default now())");
    lab().start("tugra_db_fc");
    const deps: RunDeps = { agentWs: { sendCommand: async (_s: string, cmd: string) => { const r = lab().bash(cmd); return { exitCode: r.status ?? 1, output: r.stdout }; } } };
    const check = () => checkClusterConsistency(deps, { serverId: "s", spec: spec("fs") }, { serverId: "c", spec: spec("fc") });
    const w = writers("tugra_db_fs");
    try {
      await wait(800);
      // unfenced: the copy is made while the writer commits, so the source has moved on by the time it is compared
      lab().copyDatabase("tugra_db_fs", "tugra_db_fc", "app");
      await wait(500);
      expect((await check()).find((r) => r.database === "app")!.state).toBe("data_differs");

      // fenced: the same dump and the same comparison, and the writer cannot get in between
      expect(isFenced(lab().bash(fenceLines(spec("fs")).join("\n")).stdout)).toBe(true);
      lab().copyDatabase("tugra_db_fs", "tugra_db_fc", "app");
      await wait(800);
      expect((await check()).find((r) => r.database === "app")!.state).toBe("ok");
    } finally {
      w.stop();
    }
  }, 120_000);

  it("fencing twice adds the two rules once, keeps the file's owner and mode, and survives a restart of the server", () => {
    lab().start("tugra_db_fi", { tcp: true });
    const hba = join(lab().root, "tugra_db_fi", "data", "pg_hba.conf");
    const mode = statSync(hba).mode;
    lab().bash(fenceLines(spec("fi")).join("\n"));
    lab().bash(fenceLines(spec("fi")).join("\n"));
    const text = readFileSync(hba, "utf8");
    expect(text.split("\n").filter((l) => l.includes(FENCE_TAG))).toHaveLength(2);
    expect(text.split("\n")[0]).toContain("0.0.0.0/0 reject");
    expect(statSync(hba).mode).toBe(mode);
    lab().restart("tugra_db_fi");
    expect(tcp("tugra_db_fi", "select 1").out).toMatch(/reject/i); // the fence is in the data directory, not in the server's memory
    lab().bash(unfenceLines(spec("fi")).join("\n"));
    expect(readFileSync(hba, "utf8")).not.toContain(FENCE_TAG);
    expect(tcp("tugra_db_fi", "select 1").out.trim()).toBe("1");
    // lifting it twice is harmless
    expect(isUnfenced(lab().bash(unfenceLines(spec("fi")).join("\n")).stdout)).toBe(true);
  }, 90_000);

  it("a cluster whose hba file cannot be found says so and fails (exit 3 or 4), never claims to be fenced", () => {
    const r = lab().bash(fenceLines(spec("nobody")).join("\n"));
    expect(r.status).not.toBe(0);
    expect(isFenced(r.stdout)).toBe(false);
  });

  it("never prints the password", () => {
    const r = lab().bash(fenceLines(spec("fa")).join("\n"));
    expect(r.stdout).not.toContain("pw-never-printed");
    lab().bash(unfenceLines(spec("fa")).join("\n"));
  });
});
