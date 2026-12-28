import { APPROVAL_DAYS, decideGate, verdictOf, type GateFacts, type TestVerdict } from "./decide";
import { frozenUntil, NO_GATE, readSettings, targetOf, type Freeze, type GateSettings } from "./settings";

const NOW = new Date("2026-12-28T12:00:00Z"); // a Monday
const at = (min: number) => new Date(NOW.getTime() + min * 60_000);
const tests = (over: Partial<GateSettings> = {}): GateSettings => ({ ...NO_GATE, testProfileId: "p1", ...over });
const facts = (over: Partial<GateFacts> = {}): GateFacts => ({ now: NOW, since: at(-10), commit: "known", approved: false, run: null, frozenUntil: null, ...over });
const run = (result: string | null, revisionMatch: boolean | null = null, before: TestVerdict | null = null) => ({ result, verdict: verdictOf({ result, revisionMatch }) ?? before });
const short = (s: GateSettings, f: GateFacts) => {
  const d = decideGate(s, f);
  return d.verdict === "wait" ? `wait ${d.waits.map((w) => w.code).join("+")}` : d.verdict === "stop" ? `stop ${d.code}` : d.verdict;
};

describe("the decision table", () => {
  it.each<[string, Partial<GateSettings>, Partial<GateFacts>, string]>([
    // tests
    ["passed", {}, { run: run("PASSED") }, "pass"],
    ["still running", {}, { run: run(null) }, "wait tests"],
    ["not begun", {}, {}, "wait tests"],
    ["failed", {}, { run: run("FAILED") }, "stop tests_failed"],
    ["timed out", {}, { run: run("TIMED_OUT") }, "stop tests_failed"],
    ["broke", {}, { run: run("ERROR") }, "stop no_test_result"],
    ["cancelled", {}, { run: run("CANCELLED") }, "stop no_test_result"],
    ["passed with an image of another commit", {}, { run: run("PASSED", false) }, "stop no_test_result"],
    ["no run in time", {}, { since: at(-60) }, "stop no_test_result"],
    ["not finished in time", {}, { since: at(-60), run: run(null) }, "stop no_test_result"],
    ["the commit is being read", {}, { commit: "looking" }, "wait commit"],
    ["the commit is still being read when the time is up", {}, { commit: "looking", since: at(-60) }, "stop commit_unknown"],
    ["the commit cannot be read", {}, { commit: "unknown" }, "stop commit_unknown"],
    ["there is no commit", {}, { commit: "none" }, "stop commit_unknown"],
    // the setting for what is unknown never lets a failed test through
    ["unknown may pass: no run in time", { whenUnknown: "pass" }, { since: at(-60) }, "pass"],
    ["unknown may pass: the commit cannot be read", { whenUnknown: "pass" }, { commit: "unknown" }, "pass"],
    ["unknown may pass: broke", { whenUnknown: "pass" }, { run: run("ERROR") }, "pass"],
    // a rerun that says nothing does not wipe out what the run before it said
    ["failed, then a rerun was cancelled", { whenUnknown: "pass" }, { run: run("CANCELLED", null, "failed") }, "stop tests_failed"],
    ["failed, then a rerun that goes on", {}, { run: run(null, null, "failed") }, "wait tests"],
    ["failed, then a rerun that does not end in time", { whenUnknown: "pass" }, { since: at(-60), run: run(null, null, "failed") }, "stop tests_failed"],
    ["passed, then a rerun was cancelled", {}, { run: run("CANCELLED", null, "passed") }, "pass"],
    ["unknown may pass: failed", { whenUnknown: "pass" }, { run: run("FAILED") }, "stop tests_failed"],
    ["unknown may pass: still in time", { whenUnknown: "pass" }, {}, "wait tests"],
    // together
    ["passed, but not approved", { approval: true }, { run: run("PASSED") }, "wait approval"],
    ["passed and approved", { approval: true }, { run: run("PASSED"), approved: true }, "pass"],
    ["an approval does not cover a failed test", { approval: true }, { run: run("FAILED"), approved: true }, "stop tests_failed"],
    ["everything is missing", { approval: true }, { frozenUntil: at(30) }, "wait tests+approval+freeze"],
    ["the commit is asked for once", { approval: true }, { commit: "looking" }, "wait commit+approval"],
  ])("tests: %s", (_what, settings, f, expected) => {
    expect(short(tests(settings), facts(f))).toBe(expected);
  });

  it.each<[string, Partial<GateFacts>, string]>([
    ["not yet", {}, "wait approval"],
    ["given", { approved: true }, "pass"],
    ["the commit is read first", { commit: "looking" }, "wait commit+approval"],
    ["also without a commit", { commit: "none" }, "wait approval"],
    ["also when the commit could not be read", { commit: "unknown", approved: true }, "pass"],
    ["nobody in time", { since: at(-APPROVAL_DAYS * 24 * 60) }, "stop approval_expired"],
    ["given, during a freeze", { approved: true, frozenUntil: at(5) }, "wait freeze"],
  ])("approval: %s", (_what, f, expected) => {
    expect(short({ ...NO_GATE, approval: true }, facts(f))).toBe(expected);
  });

  it("a freeze only waits, and says until when", () => {
    expect(decideGate(NO_GATE, facts({ frozenUntil: at(90) }))).toEqual({ verdict: "wait", waits: [{ code: "freeze", until: at(90) }] });
    expect(decideGate(NO_GATE, facts())).toEqual({ verdict: "pass" });
  });

  it("says until when a test is waited for", () => {
    expect(decideGate(tests({ testWaitMin: 30 }), facts())).toEqual({ verdict: "wait", waits: [{ code: "tests", until: at(20) }] });
  });
});

describe("freezes", () => {
  const weekly = (over: Partial<Extract<Freeze, { repeat: "weekly" }>> = {}): Freeze => ({ repeat: "weekly", weekdays: [1], startTime: "11:00", durationMin: 120, timezone: "UTC", ...over });
  const once = (from: number, to: number): Freeze => ({ repeat: "once", startsAt: at(from).toISOString(), endsAt: at(to).toISOString() });

  it("the end of the one that is on; those that touch or overlap are one", () => {
    expect(frozenUntil([], NOW)).toBeNull();
    expect(frozenUntil([weekly()], NOW)).toEqual(at(60));
    expect(frozenUntil([weekly({ weekdays: [2] }), once(-10, 0), once(5, 9)], NOW)).toBeNull();
    expect(frozenUntil([once(60, 90), weekly(), once(80, 200)], NOW)).toEqual(at(200));
  });

  it("hours are those of the chosen zone", () => {
    expect(frozenUntil([weekly({ startTime: "14:30", durationMin: 60, timezone: "Europe/Istanbul" })], NOW)).toEqual(at(30));
    expect(frozenUntil([weekly({ startTime: "11:30", durationMin: 60, timezone: "Europe/Istanbul" })], NOW)).toBeNull();
  });
});

describe("stored settings", () => {
  it("nothing asked for is no gate; what a newer hub added is left out; what cannot be read asks a person", () => {
    expect(readSettings(null)).toBeNull();
    expect(readSettings(undefined)).toBeNull();
    expect(readSettings({ ...NO_GATE })).toBeNull();
    expect(readSettings({ approval: true, somethingNew: 1 })).toEqual({ ...NO_GATE, approval: true });
    for (const broken of ["x", 7, { freezes: "no" }, { approval: false, whenUnknown: "maybe" }]) expect(readSettings(broken)).toEqual({ ...NO_GATE, approval: true });
  });

  it("the target changes with everything that decides what is deployed", () => {
    const app = { source: "GIT", gitUrl: "https://github.com/a/b", gitBranch: "main" };
    const all = [app, { ...app, gitBranch: "dev" }, { ...app, gitCommit: "v1" }, { ...app, gitUrl: "https://github.com/a/c" }, { source: "IMAGE", image: "nginx:1" }, { source: "IMAGE", image: "nginx:2" }, { source: "COMPOSE", composeFile: "a" }, { source: "COMPOSE", composeFile: "b" }];
    expect(new Set(all.map(targetOf)).size).toBe(all.length);
    expect(targetOf({ ...app })).toBe(targetOf(app));
  });
});
