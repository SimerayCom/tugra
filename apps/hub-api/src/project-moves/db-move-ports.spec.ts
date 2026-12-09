import { judgePorts, type DbPortChoice, type PortFacts } from "./db-move-ports";

const facts = (o: Partial<PortFacts> = {}): PortFacts => ({
  dbs: [{ id: "d1", name: "main", hostPort: 5432 }],
  taken: new Set(),
  appPorts: new Set(),
  choices: {},
  range: { min: 20000, max: 20010 },
  ...o,
});
const choose = (c: DbPortChoice) => ({ d1: c });

describe("judgePorts", () => {
  it("a database with no published port is not asked about", () => {
    expect(judgePorts(facts({ dbs: [{ id: "d1", name: "main", hostPort: null }] }))).toEqual({ infos: [], blockers: [], warnings: [] });
  });

  it("a free port is kept, and the preview says so (a warning, not a silent carry)", () => {
    const v = judgePorts(facts());
    expect(v.blockers).toEqual([]);
    expect(v.warnings).toEqual([{ code: "db_port_kept", ref: "main" }]);
    expect(v.infos).toEqual([{ databaseId: "d1", name: "main", port: 5432, conflict: false, suggestedPort: 20000, choice: "keep", final: 5432 }]);
  });

  it("a port taken on the target blocks the move until the owner chooses; a free port is suggested", () => {
    const v = judgePorts(facts({ taken: new Set([5432, 20000]) }));
    expect(v.blockers).toEqual([{ code: "db_port_conflict", ref: "main", codes: ["5432"] }]);
    expect(v.infos[0]).toMatchObject({ conflict: true, suggestedPort: 20001, choice: "keep" });
  });

  it("an app of the same project that publishes the port lands on the target too: that is a conflict", () => {
    expect(judgePorts(facts({ appPorts: new Set([5432]) })).blockers).toEqual([{ code: "db_port_conflict", ref: "main", codes: ["5432"] }]);
  });

  it("internal only: no port, said as a warning, and a conflict no longer matters", () => {
    const v = judgePorts(facts({ taken: new Set([5432]), choices: choose({ mode: "internal" }) }));
    expect(v.blockers).toEqual([]);
    expect(v.warnings).toEqual([{ code: "db_port_internal", ref: "main" }]);
    expect(v.infos[0]).toMatchObject({ choice: "internal", final: null });
  });

  it("another port: accepted when free, said as a warning, and it becomes the copy's port", () => {
    const v = judgePorts(facts({ taken: new Set([5432]), choices: choose({ mode: "port", port: 20003 }) }));
    expect(v.blockers).toEqual([]);
    expect(v.warnings).toEqual([{ code: "db_port_changed", ref: "main" }]);
    expect(v.infos[0]).toMatchObject({ choice: "port", final: 20003 });
  });

  it.each([
    ["a port that is taken", { mode: "port", port: 5432 } as DbPortChoice],
    ["a port out of range", { mode: "port", port: 70000 } as DbPortChoice],
    ["a port that is not a whole number", { mode: "port", port: 12.5 } as DbPortChoice],
  ])("%s is refused", (_n, c) => {
    const v = judgePorts(facts({ taken: new Set([5432]), choices: choose(c) }));
    expect(v.blockers).toEqual([{ code: "db_port_invalid", ref: "main", codes: [String(c.mode === "port" ? c.port : "")] }]);
  });

  it("two databases never end on the same port: a chosen port may not be another's kept one", () => {
    const v = judgePorts(
      facts({
        dbs: [{ id: "d1", name: "main", hostPort: 5432 }, { id: "d2", name: "cache", hostPort: 6379 }],
        taken: new Set([5432]),
        choices: { d1: { mode: "port", port: 6379 } },
      }),
    );
    expect(v.blockers).toEqual([{ code: "db_port_invalid", ref: "main", codes: ["6379"] }]);
  });

  it("the suggestion skips the ports the other databases keep, and none left is null", () => {
    const v = judgePorts(facts({ dbs: [{ id: "d1", name: "main", hostPort: 5432 }, { id: "d2", name: "x", hostPort: 20000 }], taken: new Set([5432]) }));
    expect(v.infos[0].suggestedPort).toBe(20001);
    const full = judgePorts(facts({ taken: new Set([5432, ...Array.from({ length: 11 }, (_, i) => 20000 + i)]) }));
    expect(full.infos[0].suggestedPort).toBeNull();
  });
});
