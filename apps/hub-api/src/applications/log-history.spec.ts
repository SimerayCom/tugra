import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOG_HISTORY_MAX_BYTES, buildLogHistoryScript, normaliseLogHistory } from "./log-history";

const APP = "cmx0mjn8b0ekvq701vic02ysr";
const NOW = new Date("2026-12-03T12:00:00Z");

/** Run the script against a temp store (the root is rewritten to the temp dir). */
function run(files: Record<string, string>, q: Parameters<typeof buildLogHistoryScript>[1]): string {
  const root = mkdtempSync(join(tmpdir(), "logstore-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  const script = buildLogHistoryScript(APP, q, NOW).replace("R='/etc/tugra/app-logs'", `R='${root}'`);
  return execFileSync("bash", ["-c", script], { encoding: "utf8" });
}

describe("reading an app's stored logs", () => {
  const files = {
    [`tugra_${APP}/2026-12-01.log`]: "2026-12-01T10:00:00Z stdout old line\n",
    [`tugra_${APP}/2026-12-02.log`]: "2026-12-02T09:00:00Z stdout boot\n2026-12-02T18:21:00Z stderr ERROR login failed\n",
    [`tugra_${APP}-worker-1/2026-12-02.log`]: "2026-12-02T18:20:00Z stdout worker tick\n",
    [`tugra_${APP}/2026-12-03.log`]: "2026-12-03T08:00:00Z stdout today\n",
    ["tugra_otherappxxxxxxxxxxxxxxxx/2026-12-02.log"]: "2026-12-02T18:00:00Z stdout not mine\n",
  };

  it("returns the window across days and compose members, in time order, never another app's lines", () => {
    const out = run(files, { since: "2026-12-02T00:00:00Z", until: "2026-12-03T23:59:59Z" });
    expect(out.trim().split("\n")).toEqual([
      "2026-12-02T09:00:00Z stdout boot",
      "2026-12-02T18:20:00Z stdout worker tick",
      "2026-12-02T18:21:00Z stderr ERROR login failed",
      "2026-12-03T08:00:00Z stdout today",
    ]);
  });

  it("finds a literal text (regex characters are not special) and keeps the newest N", () => {
    expect(run(files, { since: "2026-12-01T00:00:00Z", q: "ERROR login" }).trim()).toBe("2026-12-02T18:21:00Z stderr ERROR login failed");
    expect(run(files, { since: "2026-12-01T00:00:00Z", q: ".*" }).trim()).toBe("");
    expect(run(files, { since: "2026-12-01T00:00:00Z", limit: 2 }).trim().split("\n")).toEqual(["2026-12-02T18:21:00Z stderr ERROR login failed", "2026-12-03T08:00:00Z stdout today"]);
  });

  it("an answer larger than the agent's output cap keeps the NEWEST whole lines (the cap would keep the oldest and cut one)", () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `2026-12-02T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z stdout match ${String(i).padStart(4, "0")}`);
    const out = run({ [`tugra_${APP}/2026-12-02.log`]: `${lines.join("\n")}\n` }, { since: "2026-12-02T00:00:00Z", q: "match", limit: 5000 });
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(LOG_HISTORY_MAX_BYTES);
    const got = out.trimEnd().split("\n");
    expect(got[got.length - 1]).toBe(lines[lines.length - 1]); // the newest match is there
    expect(lines.slice(-got.length)).toEqual(got); // a contiguous run of whole lines ending at the newest
    expect(got.length).toBeGreaterThan(1000);
  });

  it("a newest line too long for one answer is skipped, not cut, and the lines before it are still returned", () => {
    const huge = `2026-12-02T11:00:00Z stdout match ${"x".repeat(LOG_HISTORY_MAX_BYTES + 10)}`;
    const body = ["2026-12-02T10:00:00Z stdout match a", "2026-12-02T10:30:00Z stdout match b", huge].join("\n");
    const out = run({ [`tugra_${APP}/2026-12-02.log`]: `${body}\n` }, { since: "2026-12-02T00:00:00Z", q: "match" });
    expect(out.trimEnd().split("\n")).toEqual(["2026-12-02T10:00:00Z stdout match a", "2026-12-02T10:30:00Z stdout match b"]);
  });

  it("says when nothing is stored", () => {
    expect(run({}, {})).toContain("TUGRA_LOGSTORE_EMPTY");
  });

  it("defaults to the last 7 days, ignores a malformed time, caps the line count, and refuses a bad app id", () => {
    expect(normaliseLogHistory({ since: "yesterday", limit: 999999 }, NOW)).toEqual({ since: "2026-11-26T12:00:00.000Z", until: "2026-12-03T12:00:00.000Z", text: "", limit: 5000 });
    expect(() => buildLogHistoryScript("../etc", {}, NOW)).toThrow();
    expect(buildLogHistoryScript(APP, { q: "x'; rm -rf / #" }, NOW)).toContain(`grep -F -- 'x'\\''; rm -rf / #'`);
  });
});
