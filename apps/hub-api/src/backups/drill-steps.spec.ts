import { checkSummary, finishedSteps, readSteps } from "./drill-steps";

const state = (out: string, exit: number | null) => Object.fromEntries(finishedSteps(out, exit, 100).map((s) => [s.key, s.state]));
const R = "TUGRA_DRILL_STEP restore 1790000000";
const C = "TUGRA_DRILL_STEP check 1790000010";
const E = "TUGRA_DRILL_STEP end 1790000011";

describe("the steps of a restore test", () => {
  it("an engine without a comparison says so instead of showing a check that passed", () => {
    expect(state([R, E].join("\n"), 0)).toEqual({ start: "done", restore: "done", check: "none", remove: "running" });
  });
  it("a copy that was not held against the live database is not shown as checked", () => {
    const list = "TUGRA_VERIFY source:\nshop 2 9\nTUGRA_VERIFY copy:\nshop 2 9";
    expect(state([R, C, list, E].join("\n"), 0).check).toBe("done");
    expect(state([R, C, "TUGRA_VERIFY the live database could not be read", E].join("\n"), 0).check).toBe("none");
  });
  it("a run whose output was cut does not claim the check", () => {
    expect(state(R, 0).check).toBe("unknown");
    expect(finishedSteps(R, 0, 100).find((s) => s.key === "restore")!.ms).toBeNull();
  });
  it("a failure lands on the step it happened in", () => {
    expect(state(`${R}\npg_restore: error`, 1)).toMatchObject({ restore: "failed", check: "pending" });
    expect(state(`${R}\n${C}\nTUGRA_VERIFY_MISMATCH shop`, 1)).toMatchObject({ restore: "done", check: "failed" });
  });
  it("a marker inside other text (a dump's own data echoed in an error) is not read as a step", () => {
    expect(state(`${R}\nERROR near "x ${C}"`, 1)).toMatchObject({ restore: "failed", check: "pending" });
  });
  it("counts the copy's own list, and stops at the first line that is not one", () => {
    expect(checkSummary(`TUGRA_VERIFY source:\na 9 9\nTUGRA_VERIFY copy:\na 2 10\nb 3 0\n${E}`)).toEqual({ compared: true, databases: 2, tables: 5 });
    expect(checkSummary(`${R}\n${E}`)).toEqual({ compared: false, databases: null, tables: null });
  });
  it("rows from before steps were kept read as none", () => {
    expect(readSteps(null)).toEqual([]);
    expect(readSteps([{ nope: 1 }])).toEqual([]);
  });
});
