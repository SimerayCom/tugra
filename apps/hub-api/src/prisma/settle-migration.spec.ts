import { judge, OPEN_ROWS_SQL, sentence, settle, type OpenMigration } from "./settle-migration";

const row = (o: Partial<OpenMigration> = {}): OpenMigration => ({ id: "m1", name: "20270101000000_x", steps: 0, failed: false, loaded: false, changed: false, ...o });

/** A database with these open records, whose migration lock is held by a session that ends after `heldFor` looks (or when it is ended). */
function world(open: OpenMigration[], o: { table?: boolean; heldFor?: number; stubborn?: boolean; works?: boolean; foreign?: boolean } = {}) {
  let held = o.heldFor ?? 0;
  const writes: { sql: string; id: unknown }[] = [];
  let ended = 0;
  const tx = {
    $queryRawUnsafe: async (sql: string) => {
      if (sql.includes("to_regclass")) return [{ there: o.table !== false }];
      if (sql.includes("pg_terminate_backend")) {
        ended++;
        if (!o.stubborn) held = 0;
        return [{ ended: true }];
      }
      if (sql.includes("AS stuck")) return held === 0 ? [] : [{ stuck: !o.works, own: !o.foreign }];
      if (sql.includes("pg_try_advisory_xact_lock")) return [{ got: held === 0 || --held < 0 }];
      return sql === OPEN_ROWS_SQL || sql.includes("LIMIT 1") ? open : [];
    },
    $executeRawUnsafe: async (sql: string, id: unknown) => (writes.push({ sql, id }), 1),
  };
  let t = 0;
  const db = { ...tx, $transaction: (fn: (x: typeof tx) => Promise<unknown>) => fn(tx) };
  const run = (atOnce = false) => settle(db as never, { atOnce, patienceMs: 1000, goneMs: 1000, now: () => t, sleep: async (ms) => void (t += ms) });
  return { run, writes, ended: () => ended };
}

describe("the record of a migration that was cut off", () => {
  it.each([
    ["Prisma counted it as run", row({ steps: 1 }), "applied"],
    ["the schema changed after it began", row({ changed: true }), "applied"],
    ["nothing changed", row(), "not-applied"],
    ["Prisma recorded an error, whatever else changed since", row({ failed: true, changed: true }), "not-applied"],
    ["the record came with a restored database: its age says nothing", row({ loaded: true, changed: true }), "unknown"],
    ["restored, and nothing is newer: still no answer", row({ loaded: true }), "unknown"],
    ["restored, but Prisma had recorded the error itself", row({ loaded: true, failed: true }), "not-applied"],
  ] as const)("%s", (_n, m, verdict) => expect(judge(m)).toBe(verdict));

  it("nothing is open, or the database is new: nothing is written and nobody is stopped", async () => {
    for (const w of [world([]), world([], { table: false })]) {
      expect(await w.run()).toEqual({ state: "nothing" });
      expect(w.writes).toEqual([]);
      expect(w.ended()).toBe(0);
    }
    expect(sentence({ state: "nothing" })).toBeNull();
  });
  it("it went through: finished; it did not: rolled back, so that it runs again. Only that record is written", async () => {
    const yes = world([row({ changed: true })]);
    expect(await yes.run()).toMatchObject({ state: "applied" });
    expect(yes.writes).toEqual([{ sql: expect.stringMatching(/^UPDATE _prisma_migrations SET finished_at = now\(\), applied_steps_count = 1.* WHERE id = \$1 AND finished_at IS NULL AND rolled_back_at IS NULL$/), id: "m1" }]);
    const no = world([row()]);
    expect(await no.run()).toMatchObject({ state: "not-applied" });
    expect(no.writes).toEqual([{ sql: expect.stringMatching(/^UPDATE _prisma_migrations SET rolled_back_at = now\(\) WHERE id = \$1 AND finished_at IS NULL AND rolled_back_at IS NULL$/), id: "m1" }]);
  });
  it.each([[[row({ loaded: true })]], [[row(), row({ id: "m2", name: "b" })]]])("it can not be told: the record stays, and the owner is told which", async (open) => {
    const w = world(open);
    const r = await w.run();
    expect(r.state).toBe("unknown");
    expect(w.writes).toEqual([]);
    expect(sentence(r)).toContain(open[open.length - 1].name);
  });
  it("the migration is stuck behind a lock in the server: it may still go on, and is stopped only when the patience is over", async () => {
    const quick = world([row({ changed: true })], { heldFor: 2 });
    expect(await quick.run()).toMatchObject({ state: "applied" });
    expect(quick.ended()).toBe(0);
    const stuck = world([row()], { heldFor: 1000 });
    expect(await stuck.run()).toMatchObject({ state: "not-applied" });
    expect(stuck.ended()).toBe(1);
    const now = world([row()], { heldFor: 1000 });
    expect(await now.run(true)).toMatchObject({ state: "not-applied" });
    expect(now.ended()).toBe(1);
  });
  it("one that works is left to end, however long it takes: it may be another hub's; only a hub told to stop ends it", async () => {
    const w = world([row({ changed: true })], { heldFor: 4 * 60 * 10, works: true }); // ten minutes of looks
    expect(await w.run()).toMatchObject({ state: "applied" });
    expect(w.ended()).toBe(0);
    const never = world([row()], { heldFor: 1e9, works: true });
    expect(await never.run()).toEqual({ state: "busy" });
    expect(never.ended()).toBe(0);
    expect(never.writes).toEqual([]);
    const stop = world([row()], { heldFor: 1e9, works: true });
    expect(await stop.run(true)).toMatchObject({ state: "not-applied" });
    expect(stop.ended()).toBe(1);
    const other = world([row()], { heldFor: 1e9, works: true, foreign: true }); // told to stop, but the migration is another hub's
    expect(await other.run(true)).toEqual({ state: "busy" });
    expect(other.ended()).toBe(0);
  });
  it("it does not go away: the record is not touched while it may still go through", async () => {
    const w = world([row()], { heldFor: 1000, stubborn: true });
    expect(await w.run()).toEqual({ state: "busy" });
    expect(w.writes).toEqual([]);
  });
});
