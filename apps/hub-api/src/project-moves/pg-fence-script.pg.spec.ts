import { readdirSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DbSpec } from "../databases/database-script";
import { checkClusterConsistency, type RunDeps } from "./db-consistency-run";
import { FENCE_TAG, fenceHolds, fenceHoldsLines, fenceLines, fenceReason, isFenced, isUnfenced, unfenceLines } from "./pg-fence-script";
import { describePg, until } from "./testing/pg-lab";

const spec = (id: string): DbSpec => ({ id, engine: "POSTGRES", image: "postgres:16-alpine", port: 5432, credentials: { username: "tugra", password: "pw-never-printed", database: "app" } });

describePg("the write fence against a real Postgres that clients reach over TCP", (lab) => {
  const tcp = (c: string, sql: string): { status: number | null; out: string } => {
    const r = lab().bash(`psql -X -q -At -h 127.0.0.1 -p ${lab().portOf(c)} -U tugra -d app -c ${JSON.stringify(sql)} 2>&1`);
    return { status: r.status, out: r.stdout };
  };
  const rows = (c: string, t = "w"): number => Number(lab().sql(c, "app", `select count(*) from ${t}`).trim());
  /** Only to give something that must NOT happen its chance; what must happen is awaited with `until`. */
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const more = (c: string, than: number) => until(`${c} has more than ${than} rows`, () => rows(c) > than);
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
      await more("tugra_db_fa", 5); // the writers are getting rows in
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
      await more("tugra_db_fa", at); // the reconnecting writer is back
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
      await more("tugra_db_fs", 0);
      // unfenced: the copy is made while the writer commits, so the source has moved on by the time it is compared
      lab().copyDatabase("tugra_db_fs", "tugra_db_fc", "app");
      await more("tugra_db_fs", rows("tugra_db_fc"));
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

  const hbaOf = (c: string): string => join(lab().root, c, "data", "pg_hba.conf");

  it("a reload the server does not accept is never reported as a fence: the file goes back and a client still gets in", () => {
    lab().start("tugra_db_fb", { tcp: true });
    const hba = hbaOf("tugra_db_fb");
    // a line the server cannot parse: it keeps running on the rules it had (the reload is refused) while the file would say something else
    writeFileSync(hba, `${readFileSync(hba, "utf8")}host all all 10.0.0.0/8 nosuchmethod\n`);
    const before = readFileSync(hba, "utf8");
    const r = lab().bash(fenceLines(spec("fb")).join("\n"));
    expect(isFenced(r.stdout)).toBe(false);
    expect(r.status).not.toBe(0);
    expect(readFileSync(hba, "utf8")).toBe(before); // put back as it was
    expect(tcp("tugra_db_fb", "select 1").out.trim()).toBe("1"); // and nobody was shut out in the meantime
  }, 90_000);

  it("a cluster's own wildcard reject is not taken for the fence: lifting ours leaves exactly the file it had, and the move does not wait for it to vanish", () => {
    lab().start("tugra_db_fw", { tcp: true });
    const hba = hbaOf("tugra_db_fw");
    writeFileSync(hba, `host all all 0.0.0.0/0 reject\n${readFileSync(hba, "utf8")}`); // the cluster's owner keeps network clients out
    lab().bash(`psql -X -q -h '${lab().socketOf("tugra_db_fw")}' -p ${lab().portOf("tugra_db_fw")} -U tugra -d app -c 'select pg_reload_conf()' >/dev/null`);
    const original = readFileSync(hba, "utf8");
    expect(isFenced(lab().bash(fenceLines(spec("fw")).join("\n")).stdout)).toBe(true);
    const u = lab().bash(unfenceLines(spec("fw")).join("\n"), 60_000);
    expect(isUnfenced(u.stdout)).toBe(true);
    expect(readFileSync(hba, "utf8")).toBe(original);
    expect(tcp("tugra_db_fw", "select 1").out).toMatch(/reject/i); // still the owner's rule, not ours, not lifted
  }, 120_000);

  it("a superuser on the container's unix socket that keeps writing is ended, and one that reconnects makes the fence fail closed and say so", async () => {
    lab().start("tugra_db_fk", { tcp: true });
    lab().sql("tugra_db_fk", "app", "create table w(id serial primary key, at timestamptz default now())");
    const sock = lab().socketOf("tugra_db_fk");
    const p = lab().portOf("tugra_db_fk");
    const keep = lab().spawnBackground(`printf 'insert into w default values\\n\\\\watch 0.05\\n' | psql -X -q -h '${sock}' -p ${p} -U tugra -d app`);
    try {
      await more("tugra_db_fk", 5);
      const r = lab().bash(fenceLines(spec("fk")).join("\n"));
      expect(isFenced(r.stdout)).toBe(true);
      const at = rows("tugra_db_fk");
      await wait(1200);
      expect(rows("tugra_db_fk")).toBe(at); // the socket writer is gone, not just the network ones
    } finally {
      keep.stop();
      lab().bash(unfenceLines(spec("fk")).join("\n"));
    }
    const hop = lab().spawnBackground(`while true; do psql -X -q -h '${sock}' -p ${p} -U tugra -d app -c 'insert into w default values' 2>/dev/null; sleep 0.05; done`);
    try {
      await more("tugra_db_fk", rows("tugra_db_fk"));
      const r = lab().bash(fenceLines(spec("fk")).join("\n"), 90_000, true);
      expect(isFenced(r.stdout)).toBe(false);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("TUGRA_FENCE_SOCKET");
    } finally {
      hop.stop();
      lab().bash(unfenceLines(spec("fk")).join("\n"));
    }
  }, 180_000);

  it("an enabled logical-replication subscription (its apply worker commits on its own) stops the fence; once it is disabled the fence holds", async () => {
    lab().start("tugra_db_fp", { tcp: true, args: ["-c", "wal_level=logical"] });
    lab().start("tugra_db_fq", { tcp: true });
    lab().sql("tugra_db_fp", "app", "create table w(id int primary key)");
    lab().sql("tugra_db_fp", "app", "create publication pub for table w");
    lab().sql("tugra_db_fq", "app", "create table w(id int primary key)");
    lab().sql("tugra_db_fq", "app", `create subscription sub connection 'host=127.0.0.1 port=${lab().portOf("tugra_db_fp")} dbname=app user=tugra' publication pub`);
    await until("the subscription's first copy is over", () => lab().sql("tugra_db_fq", "app", "select srsubstate from pg_subscription_rel").trim() === "r");
    lab().sql("tugra_db_fp", "app", "insert into w values (1)");
    await until("the row arrives", () => rows("tugra_db_fq") === 1); // the subscriber writes without any client
    const r = lab().bash(fenceLines(spec("fq")).join("\n"), 90_000, true);
    expect(isFenced(r.stdout)).toBe(false);
    expect(r.stderr).toContain("TUGRA_FENCE_REPL");
    lab().sql("tugra_db_fq", "app", "alter subscription sub disable");
    await until("the apply worker has ended", () => lab().sql("tugra_db_fq", "app", "select count(*) from pg_stat_subscription where pid is not null").trim() === "0");
    const ok = lab().bash(fenceLines(spec("fq")).join("\n"), 90_000, true);
    expect(isFenced(ok.stdout)).toBe(true);
    lab().bash(unfenceLines(spec("fq")).join("\n"));
    lab().sql("tugra_db_fq", "app", "alter subscription sub set (slot_name = NONE)");
    lab().sql("tugra_db_fq", "app", "drop subscription sub");
  }, 180_000);

  it("the fence can be checked again at any time: it holds while the rules are loaded, not once they are lifted, and not with a foreign session on the socket", async () => {
    lab().start("tugra_db_fh", { tcp: true });
    const holds = (opts: { uncapped?: boolean } = {}) => lab().bash(fenceHoldsLines(spec("fh")).join("\n"), 60_000, opts.uncapped);
    expect(fenceHolds(holds().stdout)).toBe(false); // nothing is fenced yet
    expect(isFenced(lab().bash(fenceLines(spec("fh")).join("\n")).stdout)).toBe(true);
    expect(fenceHolds(holds().stdout)).toBe(true);
    const sleeper = lab().spawnBackground(`psql -X -q -h '${lab().socketOf("tugra_db_fh")}' -p ${lab().portOf("tugra_db_fh")} -U tugra -d app -c 'select pg_sleep(60)'`);
    try {
      await until("the foreign session is there", () => lab().sql("tugra_db_fh", "app", "select count(*) from pg_stat_activity where query like 'select pg_sleep(60)%'").trim() === "1");
      const r = holds({ uncapped: true });
      expect(fenceHolds(r.stdout)).toBe(false);
      expect(r.stderr).toContain("TUGRA_FENCE_SOCKET");
      expect(fenceReason(r.stderr)).toMatch(/local socket/);
    } finally {
      sleeper.stop();
    }
    lab().bash(unfenceLines(spec("fh")).join("\n"));
    expect(fenceHolds(holds().stdout)).toBe(false);
  }, 120_000);

  it("the unfence leaves no marker files behind, and its words name what stopped it", () => {
    lab().start("tugra_db_fm", { tcp: true });
    const dir = join(lab().root, "tugra_db_fm", "data");
    lab().bash(fenceLines(spec("fm")).join("\n"));
    lab().bash(unfenceLines(spec("fm")).join("\n"));
    expect(readdirSync(dir).filter((f) => f.includes("tugra-move"))).toEqual([]);
    expect(fenceReason("x TUGRA_FENCE_REPL 2")).toMatch(/2 logical-replication/);
    expect(fenceReason("TUGRA_FENCE_BGW pg_cron launcher")).toMatch(/pg_cron launcher/);
    expect(fenceReason("nothing here")).toBeNull();
  }, 60_000);

  it("never prints the password", () => {
    const r = lab().bash(fenceLines(spec("fa")).join("\n"));
    expect(r.stdout).not.toContain("pw-never-printed");
    lab().bash(unfenceLines(spec("fa")).join("\n"));
  });
});
