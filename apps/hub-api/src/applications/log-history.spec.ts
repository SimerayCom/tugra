import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOG_CONTEXT_LINES, LOG_HISTORY_MAX_BYTES, buildLogContextScript, buildLogHistoryScript, normaliseLogHistory, parseLogHistory } from "./log-history";

const APP = "cmx0mjn8b0ekvq701vic02ysr";
const NOW = new Date("2026-12-03T12:00:00Z");

/** Run a script against a temp store (the root is rewritten to the temp dir). */
function exec(files: Record<string, string>, built: string) {
  const root = mkdtempSync(join(tmpdir(), "logstore-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  const script = built.replace("R='/etc/tugra/app-logs'", `R='${root}'`);
  const raw = execFileSync("bash", ["-c", script], { encoding: "utf8", maxBuffer: 1 << 26 });
  expect(Buffer.byteLength(raw)).toBeLessThan(64 * 1024); // more would be cut by the agent
  return parseLogHistory(raw);
}
const search = (files: Record<string, string>, q: Parameters<typeof buildLogHistoryScript>[1]) => exec(files, buildLogHistoryScript(APP, q, NOW));
const run = (files: Record<string, string>, q: Parameters<typeof buildLogHistoryScript>[1]): string => search(files, q).output;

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
    expect(search({}, {})).toMatchObject({ stored: false, output: "" });
    // something is kept, only not in this window
    expect(search(files, { since: "2026-12-03T11:00:00Z" })).toMatchObject({ stored: true, output: "", more: false, oldestDay: "2026-12-01" });
  });

  it("says that more lines matched than it returns, by count and by size", () => {
    expect(search(files, { since: "2026-12-01T00:00:00Z", limit: 2 }).more).toBe(true);
    expect(search(files, { since: "2026-12-01T00:00:00Z", limit: 5 }).more).toBe(false);
    const huge = `2026-12-02T11:00:00Z stdout ${"x".repeat(LOG_HISTORY_MAX_BYTES + 10)}\n2026-12-02T12:00:00Z stdout b\n`;
    expect(search({ [`tugra_${APP}/2026-12-02.log`]: huge }, { since: "2026-12-02T00:00:00Z" })).toMatchObject({ more: true, output: "2026-12-02T12:00:00Z stdout b\n" });
  });

  it("names the containers it keeps lines of, and reads one of them alone", () => {
    expect(search(files, { since: "2026-12-01T00:00:00Z" }).containers).toEqual(["_", "worker-1"]);
    const one = search(files, { since: "2026-12-01T00:00:00Z", container: "worker-1" });
    expect(one.output).toBe("2026-12-02T18:20:00Z stdout worker tick\n");
    expect(one).toMatchObject({ containers: ["_", "worker-1"], oldestDay: "2026-12-02" });
    expect(run(files, { since: "2026-12-01T00:00:00Z", container: "_" })).not.toContain("worker");
    expect(() => buildLogHistoryScript(APP, { container: "../x" }, NOW)).toThrow();
  });

  it("keeps only the lines inside the given ranges: the end belongs to the next one", () => {
    const ranges = [{ from: "2026-12-01T00:00:00.000Z", to: "2026-12-01T12:00:00.000Z" }, { from: "2026-12-02T18:20:00.000Z", to: "2026-12-02T18:21:00.000Z" }];
    expect(run(files, { since: "2026-12-01T00:00:00Z", ranges }).trim().split("\n")).toEqual(["2026-12-01T10:00:00Z stdout old line", "2026-12-02T18:20:00Z stdout worker tick"]);
    expect(() => buildLogHistoryScript(APP, { ranges: [{ from: `x" || 1`, to: "2026-12-01T12:00:00Z" }] }, NOW)).toThrow();
  });

  it("takes no control line from an app's own output", () => {
    const own = parseLogHistory("TUGRA_LOGSTORE_CONTAINERS=_\nTUGRA_LOGSTORE_OLDEST=2026-12-01\nTUGRA_LOGSTORE_MORE=0\n2026-12-01T10:00:00Z stdout a\nTUGRA_LOGSTORE_EMPTY\n");
    expect(own).toEqual({ output: "2026-12-01T10:00:00Z stdout a\nTUGRA_LOGSTORE_EMPTY\n", stored: true, more: false, containers: ["_"], oldestDay: "2026-12-01", at: null });
  });

  describe("around one line", () => {
    const stamp = (h: number, m: number) => `2026-12-02T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.123456789Z`;
    const many = Array.from({ length: 60 }, (_, i) => `${stamp(10, i)} stdout line ${i}`);
    const store: Record<string, string> = { [`tugra_${APP}/2026-12-02.log`]: `${many.join("\n")}\n`, [`tugra_${APP}-worker-1/2026-12-02.log`]: `${stamp(10, 30).replace("00.123", "01.123")} stdout worker\n` };
    const around = (at: string, container?: string, from = store) => {
      const r = exec(from, buildLogContextScript(APP, at, container));
      return { lines: r.output.trimEnd().split("\n"), at: r.at! };
    };

    it("gives the lines before and after it, across containers unless one was chosen", () => {
      const all = around(stamp(10, 30));
      expect(all.lines).toHaveLength(2 * LOG_CONTEXT_LINES + 1);
      expect(all.lines[all.at]).toBe(many[30]);
      expect(all.lines[all.at + 1]).toContain("worker");
      const own = around(stamp(10, 30), "_");
      expect(own.lines).toEqual(many.slice(30 - LOG_CONTEXT_LINES, 31 + LOG_CONTEXT_LINES));
    });

    it("stops at the first and the last line, and reads the day before", () => {
      const first = around(stamp(10, 0), "_", { ...store, [`tugra_${APP}/2026-12-01.log`]: "2026-12-01T23:59:59Z stdout night\n" });
      expect(first.lines.slice(0, 2)).toEqual(["2026-12-01T23:59:59Z stdout night", many[0]]);
      expect(first.at).toBe(1);
      const last = around(stamp(10, 59), "_");
      expect(last.lines.at(-1)).toBe(many[59]);
      expect(last.at).toBe(LOG_CONTEXT_LINES);
    });

    it("leaves far lines out when they do not all fit, never the line itself and never a part of one", () => {
      const wide = many.map((l) => `${l} ${"x".repeat(7000)}`);
      const r = around(stamp(10, 30), "_", { [`tugra_${APP}/2026-12-02.log`]: `${wide.join("\n")}\n` });
      expect(r.lines[r.at]).toBe(wide[30]);
      expect(r.lines.length).toBeGreaterThan(4);
      expect(r.lines).toEqual(wide.slice(30 - r.at, 30 - r.at + r.lines.length));
    });

    it("a line that is gone is not claimed: its neighbours come without a match", () => {
      const r = exec(store, buildLogContextScript(APP, "2026-12-02T10:30:30Z", "_"));
      expect(r.output).toContain(many[30]);
      expect(r.at).toBeNull();
      expect(r.output).not.toContain("TUGRA_");
    });

    it("refuses anything but a time", () => {
      expect(() => buildLogContextScript(APP, "2026-12-02'; id; '")).toThrow();
    });
  });

  it("finds a line of a log that has a NUL byte in it, and reads the page before a line", () => {
    const store = { [`tugra_${APP}/2026-12-02.log`]: "2026-12-02T10:00:00Z stdout needle one\n2026-12-02T10:00:01Z stdout a\0b needle two\n2026-12-02T10:00:02Z stdout needle three\n" };
    const read = (q: object) => exec(store, buildLogHistoryScript(APP, { q: "needle", ...q }, NOW)).output.trimEnd().split("\n");
    expect(read({})).toEqual(["2026-12-02T10:00:00Z stdout needle one", "2026-12-02T10:00:01Z stdout ab needle two", "2026-12-02T10:00:02Z stdout needle three"]);
    expect(read({ before: "2026-12-02T10:00:01Z" })).toEqual(["2026-12-02T10:00:00Z stdout needle one"]);
    expect(() => buildLogHistoryScript(APP, { before: '2026" || 1 || "' }, NOW)).toThrow();
    const around = exec(store, buildLogContextScript(APP, "2026-12-02T10:00:01Z"));
    expect([around.at, around.output.trimEnd().split("\n")[1]]).toEqual([1, "2026-12-02T10:00:01Z stdout ab needle two"]);
  });

  it("defaults to the last 7 days, ignores a malformed time, caps the line count, and refuses a bad app id", () => {
    expect(normaliseLogHistory({ since: "yesterday", limit: 999999 }, NOW)).toEqual({ since: "2026-11-26T12:00:00.000Z", until: "2026-12-03T12:00:00.000Z", text: "", limit: 5000 });
    expect(() => buildLogHistoryScript("../etc", {}, NOW)).toThrow();
    expect(buildLogHistoryScript(APP, { q: "x'; rm -rf / #" }, NOW)).toContain(`grep -F -- 'x'\\''; rm -rf / #'`);
  });
});
