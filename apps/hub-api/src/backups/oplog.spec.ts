import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { buildDatabaseRunScript, buildDbRemoveScript, type DbSpec } from "../databases/database-script";
import {
  buildMongoApplyScript,
  buildMongoBaseScript,
  buildMongoPreflightScript,
  buildMongoVerifyScript,
  buildOplogShipScript,
  isOplogName,
  oplogGcPlan,
  oplogIntervals,
  oplogRanges,
  oplogResume,
  oplogSliceName,
  oplogTailCommand,
  parseMongoVerify,
  parseOplogAnchor,
  parseOplogStatus,
  parseSliceName,
} from "./oplog";
import type { DestinationSpec } from "./destination";
import type { BaseCandidate, WalObject } from "./pitr-restore-script";

const LOCAL: DestinationSpec = { type: "LOCAL", encryption: { enabled: false, key: "" } };
const PASSWORD = "s3cr3t-pa55";
const spec: DbSpec = {
  id: "cm0000000000000000000001",
  engine: "MONGO",
  image: "mongo:7",
  port: 27017,
  credentials: { username: "root", password: PASSWORD, database: "admin" },
};
const ts = (t: number, i = 0) => ({ t, i });
const slice = (from: number, to: number): WalObject => ({ name: oplogSliceName(ts(from), ts(to)), size: 1, mtime: new Date(to * 1000) });
const base = (anchor: number, doneAt: number): BaseCandidate => ({ id: `b${anchor}`, createdAt: new Date(anchor * 1000), completedAt: new Date(doneAt * 1000), startLsn: `${anchor}:0`, timeline: 1 });

describe("oplog slice names", () => {
  it("round-trips and sorts by time", () => {
    const a = oplogSliceName(ts(99, 1), ts(100));
    const b = oplogSliceName(ts(100), ts(2000));
    expect(parseSliceName(a)).toEqual({ from: ts(99, 1), to: ts(100) });
    expect([b, a].sort()).toEqual([a, b]);
    expect(isOplogName("oplog.1.0.2.0")).toBe(false);
    expect(isOplogName(`${a};rm`)).toBe(false);
  });
});

describe("oplogResume", () => {
  it("goes on with the stored chain while the oplog holds its end", () => {
    expect(oplogResume(ts(500), [ts(100)], ts(50))).toEqual({ from: ts(500), gap: false });
  });
  it("starts at a base when the chain is older than every base (recovery was off in between)", () => {
    expect(oplogResume(ts(80), [ts(100)], ts(10))).toEqual({ from: ts(100), gap: false });
  });
  it("starts at a later base after a rollover, and reports a gap when none is left", () => {
    expect(oplogResume(ts(200), [ts(100), ts(900)], ts(600))).toEqual({ from: ts(900), gap: false });
    expect(oplogResume(ts(200), [ts(100)], ts(600))).toEqual({ from: null, gap: true });
  });
  it("has nothing to do without a base", () => {
    expect(oplogResume(null, [], ts(1))).toEqual({ from: null, gap: false });
  });
});

describe("oplogRanges", () => {
  it("cuts a backlog into bounded, joined ranges and leaves the newest seconds", () => {
    expect(oplogRanges(ts(1000, 5), ts(2500))).toEqual([
      { from: ts(1000, 5), to: ts(1900) },
      { from: ts(1900), to: ts(2490) },
    ]);
    expect(oplogRanges(ts(1000), ts(1005))).toEqual([]);
  });
});

describe("oplogIntervals", () => {
  it("chains from the slice that holds the anchor and stops at a hole", () => {
    const picks = oplogIntervals([base(150, 160)], [slice(100, 200), slice(200, 300), slice(400, 500)], 100);
    expect(picks).toHaveLength(1);
    expect(picks[0].run.map((o) => o.name)).toEqual([slice(100, 200).name, slice(200, 300).name]);
    expect(picks[0].reach).toEqual(new Date(300_000));
  });
  it("leaves out a base no slice holds", () => {
    expect(oplogIntervals([base(50, 60)], [slice(100, 200)], 100)).toEqual([]);
  });
});

describe("oplogGcPlan", () => {
  it("reclaims only what ends before the oldest kept base", () => {
    const plan = oplogGcPlan(["900:0", "300:0"])!;
    expect(plan.candidates([slice(100, 200), slice(200, 300), slice(250, 350)])).toEqual([slice(100, 200).name, slice(200, 300).name]);
  });
  it("keeps everything when a base has no anchor", () => {
    expect(oplogGcPlan(["900:0", null])).toBeNull();
  });
});

describe("parsers", () => {
  it("reads the marker lines", () => {
    expect(parseMongoVerify("TUGRA_MONGO_VERIFY ok ts=12:3\n")).toEqual({ wal: "12:3" });
    expect(parseOplogAnchor("some text TUGRA_MONGO_ANCHOR 12:3 more")).toBe("12:3");
    expect(parseOplogStatus("TUGRA_OPLOG_STATUS first=1:2 last=3:4")).toEqual({ first: ts(1, 2), last: ts(3, 4) });
  });
});

describe("scripts", () => {
  it("never carry the password", () => {
    const scripts = [
      buildMongoPreflightScript(spec),
      buildMongoVerifyScript(spec),
      buildMongoBaseScript(spec, "x.basebackup.archive.gz", LOCAL),
      buildOplogShipScript(spec, [{ from: ts(1), to: ts(2) }], LOCAL),
      buildMongoApplyScript({ target: spec, srcId: "src1", baseFilename: "x.basebackup.archive.gz", dest: LOCAL, files: [slice(1, 2).name], anchor: ts(1), targetTime: new Date(5000) }),
    ];
    for (const s of scripts) expect(s).not.toContain(PASSWORD);
  });
  it("replays up to the target and refuses a foreign file name", () => {
    const input = { target: spec, srcId: "src1", baseFilename: "x.gz", dest: LOCAL, anchor: ts(1, 7), targetTime: new Date(5_500) };
    const script = buildMongoApplyScript({ ...input, files: [slice(1, 2).name] });
    expect(script).toContain("--oplogReplay --oplogLimit");
    expect(script).toContain("5:0");
    expect(script).toContain("awk -v t=1 -v i=7");
    expect(() => buildMongoApplyScript({ ...input, files: ["a; rm -rf /"] })).toThrow();
  });
});

describe("the MongoDB run script", () => {
  it("is a replica set with a key file only when recovery is on", () => {
    const off = buildDatabaseRunScript(spec);
    expect(off).toBe(buildDatabaseRunScript({ ...spec, pitr: false }));
    expect(off).not.toContain("--replSet");
    expect(off).not.toContain("/etc/tugra/dbrs");
    const on = buildDatabaseRunScript({ ...spec, pitr: true });
    expect(on).toContain("--replSet tugra-rs");
    expect(on).toContain(`/etc/tugra/dbrs/${spec.id}:/tugra-rs-src:ro`);
  });
  it("removes the key file only when asked", () => {
    expect(buildDbRemoveScript({ id: spec.id }, {})).not.toContain("/etc/tugra/dbrs");
    expect(buildDbRemoveScript({ id: spec.id }, { replKey: true })).toContain(`/etc/tugra/dbrs/${spec.id}`);
  });
});

/** The script's JavaScript against a server that answers with `replies`; returns the exit code, or 0. */
function runVerify(replies: Record<string, unknown>): number {
  const script = buildMongoVerifyScript(spec);
  const js = script.slice(script.indexOf("tugra-pitr '") + "tugra-pitr '".length, -1).replaceAll("'\\''", "'");
  class Quit extends Error {
    constructor(readonly code: number) {
      super("quit");
    }
  }
  const oplog = { find: () => ({ sort: () => ({ limit: () => ({ toArray: () => [{ ts: ts(12, 3) }] }) }) }) };
  const admin = { auth: () => 1, adminCommand: (c: Record<string, unknown>) => replies[Object.keys(c)[0]] ?? { ok: 0, code: 59 } };
  const db = { getSiblingDB: (name: string) => (name === "admin" ? admin : { oplog: { rs: oplog } }) };
  const quit = (code: number) => {
    throw new Quit(code);
  };
  try {
    runInNewContext(js, { db, quit, sleep: () => undefined, print: () => undefined, process: { env: {} } });
    return 0;
  } catch (e) {
    if (e instanceof Quit) return e.code;
    throw e;
  }
}

describe("the check after enabling", () => {
  it("fails on a standalone server that accepts writes and still holds an old oplog", () => {
    const standalone = { replSetGetStatus: { ok: 0, code: 76 }, replSetGetConfig: { ok: 0, code: 76 }, hello: { ok: 1, isWritablePrimary: true } };
    expect(runVerify(standalone)).toBe(47);
  });
  it("passes on the primary of the set", () => {
    const host = `tugra_db_${spec.id}:27017`;
    const primary = { replSetGetStatus: { ok: 1 }, replSetGetConfig: { ok: 1, config: { members: [{ host }] } }, hello: { ok: 1, setName: "tugra-rs", isWritablePrimary: true } };
    expect(runVerify(primary)).toBe(0);
  });
});

/** One oplog entry in BSON, with fields of several types in front of `ts` and one behind it. */
function entry(t: number, i: number): Buffer {
  const int32 = (v: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v);
    return b;
  };
  const field = (type: number, name: string, value: Buffer) => Buffer.concat([Buffer.from([type]), Buffer.from(`${name}\0`), value]);
  const doc = (...fields: Buffer[]) => {
    const body = Buffer.concat([...fields, Buffer.from([0])]);
    return Buffer.concat([int32(body.length + 4), body]);
  };
  const text = (v: string) => Buffer.concat([int32(v.length + 1), Buffer.from(`${v}\0`)]);
  return doc(
    field(3, "lsid", doc(field(5, "id", Buffer.concat([int32(16), Buffer.from([4]), Buffer.alloc(16, 7)])))),
    field(18, "txnNumber", Buffer.alloc(8, 1)),
    field(2, "op", text("i")),
    field(3, "o", doc(field(2, "ts", text("not this one")))),
    field(17, "ts", Buffer.concat([int32(i), int32(t)])),
    field(10, "n", Buffer.alloc(0)),
  );
}

describe("oplogTailCommand", () => {
  const tail = (entries: Buffer[], anchor: { t: number; i: number }): Buffer => {
    const dir = mkdtempSync(join(tmpdir(), "oplog-"));
    try {
      writeFileSync(join(dir, "in"), Buffer.concat(entries));
      execFileSync("sh", ["-c", oplogTailCommand("in", anchor, "out")], { cwd: dir });
      return readFileSync(join(dir, "out"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const all = [entry(100, 1), entry(150, 1), entry(150, 2), entry(1_900_000_000, 1)];

  it("keeps only the entries after the anchor", () => {
    expect(tail(all, ts(150, 1))).toEqual(Buffer.concat(all.slice(2)));
    expect(tail(all, ts(50))).toEqual(Buffer.concat(all));
    expect(tail(all, ts(2_000_000_000))).toEqual(Buffer.alloc(0));
  });
  it("fails on a cut file instead of replaying part of it", () => {
    expect(() => tail([all[0].subarray(0, 20)], ts(50))).toThrow();
  });
});
