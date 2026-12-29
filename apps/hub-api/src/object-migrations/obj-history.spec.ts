import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyMirrorError, parseContentStatus } from "./obj-parse";
import { HISTORY_INNER, buildObjContentStartScript, buildObjDuScript, buildObjStartScript, type ObjSides } from "./obj-scripts";

const ID = "ckobjmigabcdefghijklmnop";
const sides: ObjSides = {
  src: { endpoint: "https://src.example.com:9000", accessKey: "SRCAK", secretKey: "SRC-SECRET" },
  dst: { endpoint: "http://host.docker.internal:9100", accessKey: "DSTAK", secretKey: "DST-SECRET" },
};
const bucket = { idx: 0, src: "bkt", dst: "bkt2", exclude: [] as string[] };
const history = { locked: false };
const parses = (script: string) => spawnSync("bash", ["-n"], { input: script, encoding: "utf8" }).status;

describe("version by version scripts", () => {
  it("a history bucket is copied by the walker, never by mirror, and never removes, overwrites or bypasses", () => {
    const s = buildObjStartScript(sides, { id: ID, phase: "final", remove: true, preserve: true, buckets: [{ ...bucket, history }] });
    expect(parses(s)).toBe(0);
    expect(parses(HISTORY_INNER)).toBe(0);
    expect(s).toContain("history copy 'bkt' 'bkt2' '' 0 1 1");
    expect(s).not.toContain("mirror");
    expect(s).not.toMatch(/--remove|--overwrite|--bypass/);
    const run = s.split("\n").filter((l) => l.includes("docker run -d"));
    expect(run).toHaveLength(1);
  });

  it("a bucket without history keeps the mirror it had", () => {
    const s = buildObjStartScript(sides, { id: ID, phase: "seed", remove: false, preserve: true, buckets: [bucket] });
    expect(s).toContain("mirror --json --preserve 'src/bkt' 'dst/bkt2'");
    expect(s).not.toContain("--versions");
  });

  it("the full check of a history bucket runs the walker in verify mode", () => {
    const s = buildObjContentStartScript(sides, { id: ID, buckets: [{ ...bucket, history: { locked: true } }] });
    expect(parses(s)).toBe(0);
    expect(s).toContain("history verify 'bkt' 'bkt2' '' 1 1 0");
  });

  it("the destination lock is asked only for an existing bucket while the history is kept", () => {
    const ask = (dstExists: boolean, dstLock: boolean) => buildObjDuScript(sides, [{ src: "bkt", dst: "bkt2", dstExists, dstLock }]).includes("lockd_bkt");
    expect([ask(true, true), ask(false, true), ask(true, false)]).toEqual([true, false, false]);
    expect(buildObjDuScript(sides, [{ src: "bkt", dst: "bkt2", dstExists: true, dstLock: true }])).toContain("dstv_bkt");
  });

  it("the walker's own codes are kept, anything else it says is a plain failure", () => {
    const line = (code: string) => `{"status":"error","error":{"message":"TUGRA_VER ${code}"}}`;
    for (const c of ["history-differs", "history-failed", "dst-no-lock", "lock-not-carried", "lock-expired", "history-marker"]) expect(classifyMirrorError(line(c))).toBe(c);
    expect(classifyMirrorError(line("something-else"))).toBe("history-failed");
  });
});

// The real walker against a fake mc that keeps both stores in one JSON file. Needs what the agent image has: jq, sha256sum, GNU date, bash namerefs.
describe("version by version walk (run for real with a fake mc)", () => {
  const has = (cmd: string) => spawnSync("bash", ["-c", cmd]).status === 0;
  const maybe = has("command -v jq && command -v sha256sum && date -u -d 2030-01-01T00:00:00Z +%s && f(){ local -n a=$1; }; x=1; f x") ? it : it.skip;

  type Version = { id: string; data?: string; marker?: boolean; ret?: { mode: string; until: string }; hold?: boolean };
  type Default = { mode: string; validity: string };
  /** `lock`: the object lock of each side's bucket; a `null` destination exists without it, a missing one is not there yet. */
  type Stores = Record<"src" | "dst", Record<string, Version[]>> & { lock?: { src?: Default; dst?: Default | null } };

  const FAKE = `#!/usr/bin/env node
const fs = require("fs");
const file = process.env.FAKE_STORE;
const st = JSON.parse(fs.readFileSync(file, "utf8"));
const a = process.argv.slice(2);
const save = () => fs.writeFileSync(file, JSON.stringify(st));
const vid = a.includes("--version-id") ? a[a.indexOf("--version-id") + 1] : null;
const urls = a.filter((x) => /^(src|dst)\\//.test(x));
const at = (u) => { const [side, , ...rest] = u.split("/"); return { side, key: rest.join("/") }; };
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const add = (u, v) => { const { side, key } = at(u); (st[side][key] ||= []).push({ id: "d" + ++st.seq, ...v }); save(); };
const env = process.env;
const fail = (message, cause = "") => { out({ status: "error", error: { message, cause: { message: cause } } }); process.exit(1); };
const found = () => { const { side, key } = at(urls[0]); return st[side][key].find((v) => v.id === vid); };
if (a[0] === "ls") {
  const { side, key: prefix } = at(urls[0]);
  const all = a.includes("--recursive");
  for (const key of Object.keys(st[side]).sort()) {
    const name = all ? key : key.slice(prefix.length);
    if (!all && (!key.startsWith(prefix) || name.includes("/"))) continue;
    for (const v of [...st[side][key]].reverse()) out({ status: "success", type: "file", key: name, versionId: v.id, isDeleteMarker: !!v.marker, size: (v.data || "").length, lastModified: "2026-01-01T00:00:00Z" });
  }
} else if (a[0] === "cat") {
  const broken = env.FAKE_CAT_BREAKS && !st.broke;
  if (broken) { st.broke = true; save(); process.exitCode = 1; }
  process.stdout.write(broken ? found().data.slice(0, 1) : found().data);
} else if (a[0] === "cp") {
  const v = found();
  if (v.ret && env.FAKE_REFUSE_PAST && Date.parse(v.ret.until) < Date.now()) process.exit(1);
  let ret = v.ret;
  if (ret && env.FAKE_RET === "drop") ret = undefined;
  if (ret && env.FAKE_RET === "weaker") ret = { ...ret, mode: "GOVERNANCE" };
  if (ret && env.FAKE_RET === "shorter") ret = { ...ret, until: "2098-01-01T00:00:00Z" };
  add(urls[1], { data: v.data, ret });
} else if (a[0] === "rm") {
  const { side, key } = at(urls[0]);
  const list = st[side][key] || [];
  if (!(env.FAKE_RM_NOOP && (!list.length || list[list.length - 1].marker))) add(urls[0], { marker: true });
} else if (a[0] === "stat") {
  const { side, key } = at(urls[0]);
  const v = st[side][key][st[side][key].length - 1];
  out({ status: "success", type: "file", versionID: v.id, size: v.data.length });
} else if (a[0] === "mb") {
  const { side } = at(urls[0]);
  if (a.includes("--with-lock") && st.lock[side] === undefined) { st.lock[side] = { mode: "", validity: "0" }; save(); }
} else if (a[0] === "retention" && a[1] === "info" && a.includes("--default")) {
  const { side } = at(urls[0]);
  if (env.FAKE_DEF_FAILS === side) fail("Access Denied.");
  if (!st.lock[side]) fail("Remote bucket does not support locking");
  out({ status: "success", enabled: "Enabled", ...st.lock[side] });
} else if (a[0] === "retention" && a[1] === "set") {
  const [mode, span] = a.slice(3);
  st.lock[at(urls[0]).side] = { mode: mode.toUpperCase(), validity: span.replace(/d$/, "DAYS").replace(/y$/, "YEARS") };
  save();
} else if (a[0] === "retention") {
  const v = found();
  if (!v.ret) fail("Unable to get retention", "The specified object does not have a ObjectLock configuration");
  out({ status: "success", ...v.ret });
} else if (a[0] === "legalhold" && a[1] === "set") {
  found().hold = true;
  save();
} else if (a[0] === "legalhold") out({ status: "success", legalhold: found().hold ? "ON" : "OFF" });
`;

  function lab(stores: Stores) {
    const dir = mkdtempSync(join(tmpdir(), "objhist-"));
    writeFileSync(join(dir, "mc"), FAKE);
    chmodSync(join(dir, "mc"), 0o755);
    const file = join(dir, "store.json");
    writeFileSync(file, JSON.stringify({ lock: {}, ...stores, seq: 0 }));
    const run = (mode: "copy" | "verify", o: { lock?: boolean; final?: boolean; env?: Record<string, string> } = {}) => {
      const args = ["-c", HISTORY_INNER, "history", mode, "bk", "bk2", "", o.lock ? "1" : "0", o.final === false ? "0" : "1", "1"];
      const r = spawnSync("bash", args, { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_STORE: file, ...o.env }, encoding: "utf8" });
      return { code: r.status, lines: r.stdout.trim().split("\n") };
    };
    const store = () => JSON.parse(readFileSync(file, "utf8")) as Stores;
    const dst = () => store().dst;
    const lock = () => store().lock?.dst;
    const shape = (v: Version[]) => v.map((x) => (x.marker ? "-" : x.data));
    const last = (r: { lines: string[] }) => r.lines[r.lines.length - 1];
    return { run, dst, lock, shape, last, done: () => rmSync(dir, { recursive: true, force: true }) };
  }
  const source = (): Stores["src"] => ({
    "a.txt": [{ id: "s1", data: "one" }, { id: "s2", data: "two" }, { id: "s3", marker: true }],
    "b c/d.txt": [{ id: "s4", data: "three" }],
  });

  maybe("copies oldest first with delete markers, and a second run writes nothing", () => {
    const l = lab({ src: source(), dst: {} });
    expect(l.run("copy").code).toBe(0);
    expect(l.shape(l.dst()["a.txt"])).toEqual(["one", "two", "-"]);
    expect(l.shape(l.dst()["b c/d.txt"])).toEqual(["three"]);
    const before = JSON.stringify(l.dst());
    expect(l.run("copy").code).toBe(0);
    expect(JSON.stringify(l.dst())).toBe(before);
    const check = l.run("verify");
    expect(check.lines).toContain("TUGRA_OBJ_HASH 4 0 0 0");
    expect(check.lines[check.lines.length - 1]).toBe("TUGRA_OBJ_HASH_END 0");
    l.done();
  });

  maybe("continues a partial history without writing a version twice", () => {
    const l = lab({ src: source(), dst: { "a.txt": [{ id: "x", data: "one" }] } });
    expect(l.run("copy").code).toBe(0);
    expect(l.shape(l.dst()["a.txt"])).toEqual(["one", "two", "-"]);
    l.done();
  });

  maybe.each([
    ["a destination with other content", { "a.txt": [{ id: "x", data: "old" }] }],
    ["a destination with a key the source lacks", { zz: [{ id: "x", data: "z" }] }],
  ] as const)("stops on %s", (_name, dst) => {
    const l = lab({ src: source(), dst: JSON.parse(JSON.stringify(dst)) });
    const r = l.run("copy");
    expect(r.code).toBe(1);
    expect(r.lines[r.lines.length - 1]).toContain("TUGRA_VER history-differs");
    l.done();
  });

  maybe("a read that broke off once is not a difference", () => {
    const l = lab({ src: source(), dst: {} });
    expect(l.run("copy").code).toBe(0);
    expect(l.run("verify", { env: { FAKE_CAT_BREAKS: "1" } }).lines).toContain("TUGRA_OBJ_HASH 4 0 0 0");
    l.done();
  }, 30_000);

  maybe("the check counts a missing version and a changed one", () => {
    const l = lab({ src: source(), dst: { "a.txt": [{ id: "x", data: "one" }, { id: "y", data: "TWO" }] } });
    const lines = l.run("verify").lines;
    // a.txt: one same, one changed, the marker missing; "b c/d.txt" missing
    expect(lines).toContain("TUGRA_OBJ_HASH 4 3 0 0");
    const status = parseContentStatus(["TUGRA_OBJ_CONTENT_STATE 0 exited 0", "TUGRA_OBJ_CONTENT_SUM 0 4 3 0 0", "TUGRA_OBJ_CONTENT_RC 0 0", "TUGRA_OBJ_CONTENT_STATUS_END"].join("\n"));
    expect(status?.get(0)?.sum?.mismatched).toBe(3);
    l.done();
  });

  const FUTURE = "2099-01-01T00:00:00Z";
  const DEFAULT = { mode: "GOVERNANCE", validity: "30DAYS" };
  const locked = (until = FUTURE): Stores => ({
    src: { "a.txt": [{ id: "s1", data: "one", ret: { mode: "COMPLIANCE", until }, hold: true }, { id: "s2", data: "two" }] },
    dst: {},
    lock: { src: DEFAULT },
  });

  maybe("a locked bucket keeps retention and legal hold, and gets the default retention only on the final pass", () => {
    const l = lab(locked());
    expect(l.run("copy", { lock: true, final: false }).code).toBe(0);
    expect(l.dst()["a.txt"][0]).toMatchObject({ ret: { mode: "COMPLIANCE", until: FUTURE }, hold: true });
    expect(l.lock()).toEqual({ mode: "", validity: "0" });
    expect(l.run("copy", { lock: true }).code).toBe(0);
    expect(l.lock()).toEqual(DEFAULT);
    expect(l.run("verify", { lock: true }).lines).toContain("TUGRA_OBJ_HASH 2 0 0 0");
    l.done();
  });

  maybe.each(["drop", "weaker", "shorter"])("stops when the destination retention is not as strong (%s)", (how) => {
    const l = lab(locked());
    const r = l.run("copy", { lock: true, env: { FAKE_RET: how } });
    expect([r.code, l.last(r)]).toEqual([1, expect.stringContaining("TUGRA_VER lock-not-carried")]);
    expect(l.dst()["a.txt"]).toHaveLength(1);
    l.done();
  });

  maybe("sets a missing legal hold on a version an earlier run wrote", () => {
    const stores = locked();
    stores.dst = { "a.txt": [{ id: "x", data: "one", ret: { mode: "COMPLIANCE", until: FUTURE } }] };
    stores.lock!.dst = { mode: "", validity: "0" };
    const l = lab(stores);
    expect(l.run("copy", { lock: true }).code).toBe(0);
    expect(l.dst()["a.txt"][0].hold).toBe(true);
    l.done();
  });

  maybe("writes nothing into an existing destination without object lock", () => {
    const stores = locked();
    stores.lock!.dst = null;
    const l = lab(stores);
    const r = l.run("copy", { lock: true });
    expect(l.last(r)).toContain("TUGRA_VER dst-no-lock");
    expect(l.dst()).toEqual({});
    l.done();
  });

  maybe.each(["copy", "verify"] as const)("%s never takes a bucket for unlocked without seeing that", (mode) => {
    const l = lab(locked());
    expect(l.run(mode).lines.join("\n")).toContain("TUGRA_VER lock-not-carried");
    expect(l.run(mode, { env: { FAKE_DEF_FAILS: "src" } }).lines.join("\n")).toContain("TUGRA_VER history-failed");
    expect(l.dst()).toEqual({});
    l.done();
  });

  maybe("names a refused retention date that has passed", () => {
    const l = lab(locked("2000-01-01T00:00:00Z"));
    expect(l.last(l.run("copy", { lock: true, env: { FAKE_REFUSE_PAST: "1" } }))).toContain("TUGRA_VER lock-expired");
    expect(l.run("copy", { lock: true }).code).toBe(0);
    l.done();
  });

  const markers = (): Stores => ({ src: { "d/m": [{ id: "1", marker: true }, { id: "2", data: "one" }, { id: "3", marker: true }, { id: "4", marker: true }] }, dst: {} });

  maybe("keeps a leading marker and markers that follow each other", () => {
    const l = lab(markers());
    expect(l.run("copy").code).toBe(0);
    expect(l.shape(l.dst()["d/m"])).toEqual(["-", "one", "-", "-"]);
    expect(l.run("copy").code).toBe(0);
    expect(l.dst()["d/m"]).toHaveLength(4);
    l.done();
  });

  maybe("stops at a marker that was not written, before any later version", () => {
    const l = lab(markers());
    const r = l.run("copy", { env: { FAKE_RM_NOOP: "1" } });
    expect(l.last(r)).toContain("TUGRA_VER history-marker");
    expect(l.dst()["d/m"]).toBeUndefined();
    l.done();
  });
});
