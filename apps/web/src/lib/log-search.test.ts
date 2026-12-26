import { describe, it, expect } from "vitest";
import { changedFilters, deploymentName, logFileName, logFileText, logSearchParams, logSections, markMatches, NO_FILTERS } from "./log-search";
import type { LogSearch } from "./types";

const dep = { id: "clx00000000abcdefg", status: "FAILED" as const, kind: "DEPLOY", commitSha: "a41c9e2ffff", commitMessage: "Rate-limit per API key", at: "2026-12-02T10:00:00.000Z" };
const answer: LogSearch = {
  output: "2026-12-02T09:00:00.1Z stdout one\n2026-12-02T09:30:00Z stderr two words\n2026-12-02T11:00:00Z stdout three\n",
  stored: true, more: false, offline: false, containers: ["_"], keptFrom: null,
  sections: [{ deploymentId: null, build: [], run: 2 }, { deploymentId: dep.id, build: [{ line: 7, text: "npm ERR!" }], run: 1 }],
  deployments: [dep],
};

describe("log search helpers", () => {
  it("puts each line under its deployment, a deployment's build before what it ran", () => {
    const [before, own] = logSections(answer);
    expect(before.deployment).toBeNull();
    expect(before.rows.map((r) => r.raw)).toEqual(["2026-12-02T09:00:00.1Z stdout one", "2026-12-02T09:30:00Z stderr two words"]);
    expect(before.rows[1]).toMatchObject({ kind: "run", time: "2026-12-02T09:30:00Z", text: "two words" });
    expect(own.deployment).toBe(answer.deployments[0]);
    expect(own.rows.map((r) => [r.kind, r.raw])).toEqual([["build", "npm ERR!"], ["run", "2026-12-02T11:00:00Z stdout three"]]);
    expect(logSections({ ...answer, output: "", sections: [] })).toEqual([]);
  });

  it("the file holds exactly the lines on the screen, in the same order", () => {
    const text = logFileText(logSections(answer), (d) => d?.id ?? "before");
    expect(text).toBe(`=== before ===\n2026-12-02T09:00:00.1Z stdout one\n2026-12-02T09:30:00Z stderr two words\n\n=== ${dep.id} ===\nnpm ERR!\n2026-12-02T11:00:00Z stdout three\n`);
    expect(logFileName("My shop/API", new Date("2026-12-02T10:11:12Z"))).toBe("My-shop-API-logs-20261202-101112.txt");
    expect(logFileName("çğ", new Date("2026-12-02T10:11:12Z"))).toBe("app-logs-20261202-101112.txt");
  });

  it("asks with hidden secrets, and without a window for one deployment", () => {
    const now = Date.parse("2026-12-02T12:00:00.500Z");
    expect(logSearchParams({ ...NO_FILTERS, q: " x " }, 10, now)).toEqual({ q: "x", since: "2026-12-01T12:00:00Z", source: "run,build", deployment: undefined, container: undefined, limit: 10, mask: 1 });
    expect(logSearchParams({ ...NO_FILTERS, deployment: "d", run: false, container: "web-1" }, 10, now)).toMatchObject({ since: undefined, source: "build", deployment: "d", container: undefined });
  });

  it("counts the filters that differ from the start", () => {
    expect(changedFilters(NO_FILTERS)).toBe(0);
    expect(changedFilters({ ...NO_FILTERS, q: "x", hours: 1, build: false })).toBe(2);
    expect(changedFilters({ ...NO_FILTERS, hours: 1, deployment: "d", container: "c" })).toBe(2);
  });

  it("marks every literal match", () => {
    expect(markMatches("a.b a.b", "a.b")).toEqual([{ text: "a.b", hit: true }, { text: " ", hit: false }, { text: "a.b", hit: true }]);
    expect(markMatches("axb", "a.b")).toEqual([{ text: "axb", hit: false }]);
    expect(markMatches("x", "")).toEqual([{ text: "x", hit: false }]);
  });

  it("names a deployment by its commit, else by its id", () => {
    expect(deploymentName(dep)).toBe("a41c9e2");
    expect(deploymentName({ ...dep, commitSha: null })).toBe("abcdefg");
  });
});
