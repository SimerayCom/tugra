import { describe, it, expect } from "vitest";
import { scopeAllows, scopeByTeam, defaultTeamId, scopeTeamName, teamAllows } from "./team-scope";

const items = [{ teamId: "t1", n: 1 }, { teamId: "t2", n: 2 }, { teamId: "t1", n: 3 }];

describe("defaultTeamId", () => {
  const teams = [{ id: "t1" }, { id: "t2" }];

  it("keeps the active scope when it is a real team", () => {
    expect(defaultTeamId("t2", teams)).toBe("t2");
  });
  it("falls back to the first team when scope is null (all teams)", () => {
    expect(defaultTeamId(null, teams)).toBe("t1");
  });
  it("falls back to the first team when scope is stale (not in the list)", () => {
    expect(defaultTeamId("gone", teams)).toBe("t1");
  });
  it("returns '' when there are no teams", () => {
    expect(defaultTeamId(null, [])).toBe("");
    expect(defaultTeamId("t1", [])).toBe("");
  });
});

describe("scopeByTeam", () => {
  it("returns everything when no team is active (all teams)", () => {
    expect(scopeByTeam(items, null)).toEqual(items);
  });
  it("filters to the active team", () => {
    expect(scopeByTeam(items, "t1").map((i) => i.n)).toEqual([1, 3]);
  });
  it("returns [] when nothing matches", () => {
    expect(scopeByTeam(items, "t9")).toEqual([]);
  });
});

describe("scopeTeamName", () => {
  const teams = [{ id: "t1", name: "Northwind" }, { id: "t2", name: "Acme" }];
  it("is null with no team picked (all teams)", () => {
    expect(scopeTeamName(teams, null)).toBeNull();
  });
  it("names the picked team", () => {
    expect(scopeTeamName(teams, "t1")).toBe("Northwind");
  });
  it("is null for a scope that is not in the list", () => {
    expect(scopeTeamName(teams, "gone")).toBeNull();
  });
});

describe("who is offered to create something", () => {
  const reader = { id: "t1", role: "VIEWER" as const, permissions: [] };
  const dba = { id: "t2", role: "VIEWER" as const, permissions: ["databases" as const] }; // a custom role: its base role says Viewer

  it("goes by what the role grants, not by its name", () => {
    expect(teamAllows(reader, "databases")).toBe(false);
    expect(teamAllows(dba, "databases")).toBe(true);
    expect(teamAllows(dba, "servers:manage")).toBe(false);
  });
  it("looks at the team in scope, or at every team when all are shown", () => {
    expect(scopeAllows("t1", [reader, dba], "databases")).toBe(false);
    expect(scopeAllows("t2", [reader, dba], "databases")).toBe(true);
    expect(scopeAllows(null, [reader, dba], "databases")).toBe(true);
    expect(scopeAllows(null, [reader], "databases")).toBe(false);
    expect(scopeAllows("gone", [reader], "databases")).toBe(false);
  });
  it("a hub that sends no permissions, or no teams yet, hides nothing from who may be allowed", () => {
    expect(scopeAllows(null, [], "databases")).toBe(true);
    expect(scopeAllows(null, [{ id: "t1", role: "ADMIN" }], "databases")).toBe(true);
    expect(scopeAllows(null, [{ id: "t1", role: "VIEWER" }], "databases")).toBe(false);
  });
});
