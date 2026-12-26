import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HUB = join(__dirname, "..", "..");
const Skips = require("../../jest-support/skips.js");
const LIST = require("../../jest-support/expected-skips.json") as Record<string, { tests: number; needs: string }>;

const suite = (file: string, statuses: Record<string, string>) => ({
  testFilePath: join(HUB, file),
  testResults: Object.entries(statuses).map(([fullName, status]) => ({ fullName, status })),
});

describe("the reporter that names skipped tests", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "skips-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const expected = { "src/a.real.spec.ts": { tests: 2, needs: "an image" } };
  const report = (suites: unknown[], env: Record<string, string>, globalConfig = {}) => {
    let out = "";
    const r = new Skips(globalConfig, { root: HUB, expected, env, write: (s: string) => (out += s) });
    r.onRunComplete([], { testResults: suites });
    return { out, error: r.getLastError() as Error | undefined };
  };
  const ci = () => ({ GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: join(dir, "summary.md") });

  it("fails CI for a skip nobody listed, and names the test", () => {
    const r = report([suite("src/b.spec.ts", { "b needs a tool": "pending", "b works": "passed" })], ci());
    expect(r.error).toBeInstanceOf(Error);
    expect(r.out).toContain("src/b.spec.ts: 1 skipped, 0 listed");
    expect(r.out).toContain("b needs a tool");
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain("b needs a tool");
  });

  it("lets a listed skip pass, but says it was not run and what it needs", () => {
    const r = report([suite("src/a.real.spec.ts", { one: "pending", two: "pending" })], ci());
    expect(r.error).toBeUndefined();
    expect(r.out).toContain("NOT RUN here, as listed: 2 tests in 1 files");
    expect(r.out).toContain("needs an image");
  });

  it("fails CI when a listed file skips more than it is listed for", () => {
    const r = report([suite("src/a.real.spec.ts", { one: "pending", two: "pending", three: "pending" })], ci());
    expect(r.error).toBeInstanceOf(Error);
    expect(r.out).toContain("3 skipped, 2 listed");
  });

  it("only names them on another machine, and says nothing about a run narrowed to some names or without skips", () => {
    const skipped = [suite("src/b.spec.ts", { b: "pending" })];
    const local = report(skipped, {});
    expect(local.error).toBeUndefined();
    expect(local.out).toContain("src/b.spec.ts");
    expect(report(skipped, ci(), { testNamePattern: "b" })).toEqual({ out: "", error: undefined });
    expect(report([suite("src/b.spec.ts", { b: "passed" })], ci())).toEqual({ out: "", error: undefined });
  });

  it("says when a listed file ran after all", () => {
    expect(report([suite("src/a.real.spec.ts", { one: "passed" })], ci()).out).toContain("they ran: src/a.real.spec.ts");
  });

  it("lists only files that exist, each with what it needs", () => {
    for (const [file, e] of Object.entries(LIST)) {
      expect([file, existsSync(join(HUB, file))]).toEqual([file, true]);
      expect(e.tests).toBeGreaterThan(0);
      expect(e.needs).not.toBe("");
    }
  });

  it("is on for the unit tests and the e2e tests", () => {
    for (const config of ["jest.config.js", "jest-e2e.config.js"]) {
      const c = require(join(HUB, config)) as { reporters: [string, [string, { root: string }]] };
      expect(c.reporters[0]).toBe("default");
      expect(c.reporters[1][0]).toMatch(/jest-support\/skips\.js$/);
      expect(c.reporters[1][1].root).toBe(HUB);
    }
  });
});
