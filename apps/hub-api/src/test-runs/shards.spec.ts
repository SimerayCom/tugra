import { roomForShardWord, SaveTestProfileSchema } from "./dto";
import { coversAll, filesDigest, mergeParts, readShardReport, SHARD_WORD, shardCommands, shardWordOf, type EndedPart, type FileTime, type ShardReport } from "./shards";
import { inputDigest } from "./test-runs.service";

const ALL = ["a.spec.ts", "b.spec.ts", "c.spec.ts", "d.spec.ts"];
const report = (paths: string[], all = ALL): ShardReport => ({ total: all.length, set: filesDigest(all), files: paths.map((p) => [p, 10]) });

describe("the command of a part", () => {
  it("is the profile's with one more word; all parts get the same times, each its own number and mark", () => {
    const times: FileTime[] = [["b", 10], ["slow", 900], ["a", 10], ["slower", 1500], ["c", 10]];
    const parts = shardCommands(["node", "shard.js"], 3, times);
    expect(parts.map((c) => c.slice(0, -1))).toEqual(Array(3).fill(["node", "shard.js"]));
    const words = parts.map((c) => shardWordOf(c)!);
    expect(words.map((w) => [w.i, w.n, w.d])).toEqual([[0, 3, 10], [1, 3, 10], [2, 3, 10]]);
    expect(words.map((w) => w.w)).toEqual(Array(3).fill({ slower: 1500, slow: 900 })); // the others count as a usual file
    expect(new Set(words.map((w) => w.k)).size).toBe(3);
  });
  it("without an earlier run every file counts the same, and never nothing", () => {
    expect(shardWordOf(shardCommands(["x"], 2, [])[0])).toMatchObject({ d: 1000, w: {} });
    expect(shardWordOf(shardCommands(["x"], 2, [["a", 0], ["b", 0]])[0])).toMatchObject({ d: 1, w: {} });
  });
  it("stays within what the agent takes, whatever the paths are, and keeps the heaviest files", () => {
    const times = Array.from({ length: 974 }, (_, i): FileTime => [`apps/ödeme/"${"ş".repeat(150)}"/${i}.spec.ts`, i + 1]);
    const parts = shardCommands(["node", "ü".repeat(3000)], 16, times);
    for (const c of parts) expect(Buffer.byteLength(JSON.stringify(c))).toBeLessThanOrEqual(16_000);
    const kept = Object.values(shardWordOf(parts[0])!.w);
    expect(kept.length).toBeGreaterThan(5);
    expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => 974 - i));
  });
  it("a command without the word, or with one that cannot be read, has none", () => {
    expect(shardWordOf(["npm", "test"])).toBeNull();
    expect(shardWordOf([])).toBeNull();
    expect(shardWordOf(["npm", `${SHARD_WORD}{`])).toBeNull();
  });
});

describe("the report of a part", () => {
  const part = { i: 1, n: 4, k: "mark" };
  const set = filesDigest(ALL);
  const head = `TUGRA_SHARD v=1 k=mark i=1 n=4 total=4 ran=2 set=${set}`;
  const good = `${head}\nTUGRA_SHARD_FILE 12 a.spec.ts\nTUGRA_SHARD_FILE 0 with space/b.spec.ts\n`;
  it("is read from the end of the output", () => {
    const read = { total: 4, set, files: [["a.spec.ts", 12], ["with space/b.spec.ts", 0]] };
    expect(readShardReport(`PASS everything\n${good}`, part)).toEqual(read);
    expect(readShardReport(good.replace(/\n/g, "\r\n"), part)).toEqual(read);
    expect(readShardReport(`TUGRA_SHARD v=1 k=mark i=1 n=4 total=4 ran=0 set=${set}\n`, part)).toEqual({ total: 4, set, files: [] });
    // one a test printed earlier is not the last word
    expect(readShardReport(`${good.replace("ran=2", "ran=9")}${good}`, part)).toEqual(read);
  });
  it.each([
    ["nothing", "all tests passed\n"],
    ["another part's mark", good.replace("k=mark", "k=other")],
    ["another number", good.replace("i=1", "i=2")],
    ["another number of parts", good.replace("n=4", "n=5")],
    ["a missing line", good.split("\n").slice(0, 2).join("\n")],
    ["a line too many", `${good}TUGRA_SHARD_FILE 1 c.spec.ts\n`],
    ["something printed after it", `${good}Done.\n`],
    ["a first line that was cut off", good.slice(5)],
    ["a report of somebody else inside it", good.replace("TUGRA_SHARD_FILE 0", `TUGRA_SHARD v=1 k=fake i=1 n=4 total=1 ran=0 set=${set}\nTUGRA_SHARD_FILE 0`)],
    ["a path with a control character", good.replace("a.spec", "a\u0007.spec")],
    ["a path that is too long", good.replace("a.spec", "a".repeat(300))],
    ["a time that is none", good.replace(" 12 ", " -1 ")],
  ])("%s: there is no report", (_name, raw) => expect(readShardReport(raw, part)).toBeNull());
});

describe("the parts together", () => {
  it("ran every file exactly once, or did not", () => {
    const two = (a: ShardReport | null, b: ShardReport | null) => coversAll([a, b], 2);
    expect(two(report(["a.spec.ts", "c.spec.ts"]), report(["d.spec.ts", "b.spec.ts"]))).toBe(true);
    expect(two(report(ALL), report([]))).toBe(true);
    expect(two(report(["a.spec.ts"]), report(["d.spec.ts", "b.spec.ts"]))).toBe(false); // one left out
    expect(two(report(["a.spec.ts", "c.spec.ts"]), report(["c.spec.ts", "b.spec.ts"]))).toBe(false); // one twice
    expect(two(report(["a.spec.ts", "c.spec.ts"]), report(["x.spec.ts", "b.spec.ts"]))).toBe(false); // one that is not of the list
    expect(two(report(["a.spec.ts", "c.spec.ts"]), { ...report(["d.spec.ts", "b.spec.ts"]), set: "0".repeat(64) })).toBe(false);
    expect(two(report(["a.spec.ts", "c.spec.ts"]), { ...report(["d.spec.ts", "b.spec.ts"]), total: 5 })).toBe(false);
    expect(two(report([], []), report([], []))).toBe(false); // no test at all is no pass
    expect(two(report(ALL), null)).toBe(false);
    expect(coversAll([report(ALL)], 2)).toBe(false);
    expect(coversAll([], 0)).toBe(false);
  });

  const at = (s: number) => new Date(s * 1000);
  const ended = (i: number, over: Partial<EndedPart> = {}): EndedPart => ({
    shardIndex: i, result: "PASSED", reason: null, exitCode: 0, output: `part ${i} says ok\nTUGRA_SHARD v=1 k=x\nTUGRA_SHARD_FILE 1 a\n`, cpuMs: 100n, memPeakBytes: BigInt(i + 1), revisionMatch: true, endedAt: at(i), shardReport: report([ALL[i]]), ...over,
  });
  const four = (over: Record<number, Partial<EndedPart>> = {}) => mergeParts([0, 1, 2, 3].map((i) => ended(i, over[i])), 4);

  it("pass when each did; times and limits are taken together", () => {
    const w = four();
    expect(w).toMatchObject({ result: "PASSED", reason: null, exitCode: 0, cpuMs: 400n, memPeakBytes: 4n, revisionMatch: true, endedAt: at(3) });
    expect(w.output).toContain("--- part 4 of 4: PASSED ---\npart 3 says ok");
    expect(w.output).not.toContain("TUGRA_SHARD");
  });
  it("one that did not pass decides, the most telling result first", () => {
    const error = { result: "ERROR", reason: "worker_lost", exitCode: null };
    const cancelled = { result: "CANCELLED", exitCode: null };
    const late = { result: "TIMED_OUT", exitCode: 137 };
    const failed = { result: "FAILED", reason: "out_of_memory", exitCode: 1 };
    expect(four({ 1: error })).toMatchObject({ result: "ERROR", reason: "worker_lost", exitCode: null });
    expect(four({ 1: error, 2: cancelled })).toMatchObject({ result: "CANCELLED", reason: null });
    expect(four({ 1: error, 2: cancelled, 0: late })).toMatchObject({ result: "TIMED_OUT", exitCode: 137 });
    expect(four({ 1: error, 2: cancelled, 0: late, 3: failed })).toMatchObject({ result: "FAILED", reason: "out_of_memory", exitCode: 1 });
  });
  it("shows what the failing parts printed, each within its share", () => {
    const long = "x".repeat(59_990) + "\nlast line";
    const out = four({ 1: { result: "FAILED", exitCode: 1, output: long }, 3: { result: "FAILED", exitCode: 1, output: long } }).output!;
    expect(out.length).toBeLessThanOrEqual(60_000);
    expect(out).toMatch(/^--- part 2 of 4: FAILED ---\nlast line\n--- part 4 of 4: FAILED ---\nlast line$/);
  });
  it("are no pass when a part is missing or a file was left out", () => {
    expect(four({ 2: { shardReport: report([]) } })).toMatchObject({ result: "ERROR", reason: "shard_mismatch" });
    expect(four({ 2: { shardReport: null } })).toMatchObject({ result: "ERROR", reason: "shard_mismatch" });
    expect(mergeParts([ended(0, { shardReport: report(ALL) })], 4)).toMatchObject({ result: "ERROR", reason: "shard_mismatch" });
    expect(mergeParts([], 4)).toMatchObject({ result: "ERROR", reason: "shard_mismatch", exitCode: null, output: null });
  });
  it("the commit is confirmed only when every part confirmed it", () => {
    expect(four({ 2: { revisionMatch: null } }).revisionMatch).toBeNull();
    expect(four({ 2: { revisionMatch: false } }).revisionMatch).toBe(false);
  });
});

describe("a profile", () => {
  const base = { name: "unit", image: "ghcr.io/acme/tests", command: ["npm", "test"], cpuMilli: 1000, memMb: 512 };
  it("may say into how many parts, and leaves room for the extra word", () => {
    expect(SaveTestProfileSchema.parse(base).shards).toBeUndefined(); // an older client does not reset what is there
    expect(SaveTestProfileSchema.parse({ ...base, shards: 16 }).shards).toBe(16);
    for (const shards of [0, 17, 1.5]) expect(SaveTestProfileSchema.safeParse({ ...base, shards }).success).toBe(false);
    const words = Array(64).fill("x");
    expect(SaveTestProfileSchema.safeParse({ ...base, command: words, shards: 1 }).success).toBe(true);
    expect(SaveTestProfileSchema.safeParse({ ...base, command: words, shards: 2 }).success).toBe(false);
    expect(roomForShardWord(["ü".repeat(4_000)])).toBe(false);
    expect(roomForShardWord(["u".repeat(4_000)])).toBe(true);
  });
  it("the digest of a run that is not split is what it always was", () => {
    const spec = { profileId: "p", image: "i", os: "linux", arch: null, commitSha: "c", command: ["x"], cpuMilli: 1, memMb: 2, scratchMb: 3, pids: 4, timeoutSec: 5 };
    expect(inputDigest(spec, 1)).toBe(inputDigest(spec));
    expect(inputDigest(spec)).toBe("df468316996d0b733e6161a98da9568eabb2aa5767e874a575936606809362fc");
    expect(inputDigest(spec, 4)).not.toBe(inputDigest(spec));
    expect(inputDigest(spec, 4)).not.toBe(inputDigest(spec, 2));
  });
});
