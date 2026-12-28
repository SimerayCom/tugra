import type { Prisma } from "@prisma/client";
import { recordValueChanges, recordValueReads } from "./variable-history";

const AT = new Date("2026-12-28T10:20:30.123Z");
function db() {
  const run = jest.fn().mockResolvedValue(1);
  const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
  return { run, deleteMany, db: { $executeRaw: run, appVariableHistory: { deleteMany } } as never };
}

describe("the record of an app's variables", () => {
  it("dates changed values, forgets deleted names, and stores no value", async () => {
    const d = db();
    await recordValueChanges(d.db, "app1", { A: "old-secret", GONE: "x" }, { A: "new-secret", SAME: "s" }, AT);
    expect(d.deleteMany).toHaveBeenCalledWith({ where: { appId: "app1", key: { in: ["GONE"] } } });
    const q = d.run.mock.calls[0][0] as Prisma.Sql;
    expect(q.sql).toContain('"valueChangedAt"');
    expect(q.values).toEqual(["app1", "2026-12-28 10:20:30.123", ["A", "SAME"]]); // UTC text: the session's time zone does not move it
    expect(JSON.stringify(q)).not.toMatch(/old-secret|new-secret/);
  });

  it("writes nothing when nothing changed", async () => {
    const d = db();
    await recordValueChanges(d.db, "app1", { A: "1" }, { A: "1" }, AT);
    await recordValueReads(d.db, "app1", [], AT);
    expect(d.run).not.toHaveBeenCalled();
    expect(d.deleteMany).not.toHaveBeenCalled();
  });

  it("a read moves only the read date", async () => {
    const d = db();
    await recordValueReads(d.db, "app1", ["A"], AT);
    const q = d.run.mock.calls[0][0] as Prisma.Sql;
    expect(q.sql).toContain('"lastReadAt"');
    expect(q.sql).not.toContain('"valueChangedAt"');
  });
});
