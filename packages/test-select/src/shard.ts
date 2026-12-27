#!/usr/bin/env node
// Runs one part of a Jest suite: `node shard.js -- npx jest [arguments]`.
// The part is named by a word `--tugra-shard={...}` anywhere among the arguments; without it the command runs as it stands.
// Every part sees the same files and the same table of times, so each works out the same split without talking to the others.
// Only what Node brings along is used here: this one file, compiled, can be copied into any image.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

export const SHARD_WORD = "--tugra-shard=";
const MAX_PATH = 300;
/** Jest options that this runner sets itself, or that leave it without a list or an end. */
const TAKEN = ["--json", "--outputFile", "--listTests", "--runTestsByPath", "--shard", "--watch", "--watchAll"];

export interface Shard {
  /** Which part, from 0. */
  i: number;
  /** How many parts there are. */
  n: number;
  /** Known to this part only; its report carries it. */
  k: string;
  /** Milliseconds to count for a file that is not in the table. */
  d: number;
  /** File -> milliseconds it took before. */
  w: Map<string, number>;
}
export interface FileTime {
  path: string;
  ms: number;
}

const isTime = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;

export function parseShard(json: string): Shard {
  let v: Record<string, unknown> | null;
  try {
    v = JSON.parse(json) as Record<string, unknown> | null;
  } catch {
    throw new Error(`${SHARD_WORD} does not hold JSON`);
  }
  if (typeof v !== "object" || v === null) throw new Error(`${SHARD_WORD} does not hold an object`);
  const { i, n, k, d, w = {} } = v;
  if (!Number.isInteger(n) || !Number.isInteger(i) || (n as number) < 1 || (i as number) < 0 || (i as number) >= (n as number)) throw new Error(`${SHARD_WORD} names no part: i=${String(i)} n=${String(n)}`);
  if (typeof k !== "string" || !/^[\x21-\x7e]{1,200}$/.test(k)) throw new Error(`${SHARD_WORD} has no usable k`);
  if (!isTime(d)) throw new Error(`${SHARD_WORD} has no usable d`);
  if (typeof w !== "object" || w === null || Array.isArray(w) || !Object.values(w).every(isTime)) throw new Error(`${SHARD_WORD} has no usable w`);
  return { i: i as number, n: n as number, k, d, w: new Map(Object.entries(w as Record<string, number>)) };
}

/** Takes the shard word out of the arguments, wherever it stands, and the first `--` before the command. */
export function readArguments(argv: readonly string[]): { command: string[]; shard: Shard | null } {
  const words = argv.filter((a) => a.startsWith(SHARD_WORD));
  if (words.length > 1) throw new Error(`${SHARD_WORD} is there ${words.length} times`);
  const command = argv.filter((a) => !a.startsWith(SHARD_WORD));
  if (command[0] === "--") command.shift();
  if (!command.length) throw new Error("the command is missing: shard.js -- npx jest");
  return { command, shard: words.length ? parseShard(words[0].slice(SHARD_WORD.length)) : null };
}

/** In the order of code units, which no language setting of the image changes. */
const byUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const sorted = (paths: Iterable<string>): string[] => [...new Set(paths)].sort(byUnit);

/** The heaviest file first, each to the part with the least so far; the lower number wins a tie. Every file lands in exactly one part. */
export function split(files: Iterable<string>, { n, d, w }: Pick<Shard, "n" | "d" | "w">): string[][] {
  const parts = Array.from({ length: n }, () => ({ load: 0, files: [] as string[] }));
  const weighed = sorted(files).map((path) => ({ path, ms: w.get(path) ?? d }));
  weighed.sort((a, b) => b.ms - a.ms || byUnit(a.path, b.path));
  for (const f of weighed) {
    const least = parts.reduce((a, b) => (b.load < a.load ? b : a));
    least.load += f.ms;
    least.files.push(f.path);
  }
  return parts.map((p) => p.files.sort(byUnit));
}

/** What the hub reads at the end of the output. */
export function report({ i, n, k }: Pick<Shard, "i" | "n" | "k">, all: Iterable<string>, ran: readonly FileTime[]): string {
  const list = sorted(all);
  const set = createHash("sha256").update(list.join("\n")).digest("hex");
  return [`TUGRA_SHARD v=1 k=${k} i=${i} n=${n} total=${list.length} ran=${ran.length} set=${set}`, ...ran.map((f) => `TUGRA_SHARD_FILE ${f.ms} ${f.path}`)].map((l) => `${l}\n`).join("");
}

/** The time of every file in Jest's result; null unless those are exactly the files it was given. */
export function timesOf(result: string, root: string, mine: readonly string[]): FileTime[] | null {
  const ms = new Map<string, number>();
  for (const t of (JSON.parse(result) as { testResults: { name: string; startTime: number; endTime: number }[] }).testResults) {
    const path = relative(root, t.name);
    // a file that belongs to two Jest projects is there twice
    ms.set(path, (ms.get(path) ?? 0) + Math.max(0, Math.round(t.endTime - t.startTime) || 0));
  }
  return ms.size === mine.length && mine.every((p) => ms.has(p)) ? mine.map((path) => ({ path, ms: ms.get(path)! })) : null;
}

const say = (line: string): void => void process.stderr.write(`test-shard: ${line}\n`);

function listTests([program, ...args]: string[], root: string): string[] {
  const r = spawnSync(program, [...args, "--listTests", "--json"], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
  const line = (r.stdout ?? "").split("\n").reverse().find((l) => l.startsWith("["));
  let found: unknown;
  try {
    found = r.status === 0 && line !== undefined ? JSON.parse(line) : null;
  } catch {
    found = null;
  }
  if (!Array.isArray(found)) throw new Error(`the command did not list its tests as Jest does: ${(r.error?.message ?? (r.stderr || "it said nothing")).trim().slice(-2000)}`);
  const files = sorted((found as string[]).map((f) => relative(root, f)));
  // eslint-disable-next-line no-control-regex
  const odd = files.find((f) => f.length > MAX_PATH || /[\u0000-\u001f\u007f-\u009f]/.test(f));
  if (odd !== undefined) throw new Error(`a test file cannot be reported, its path is too long or holds a control character: ${JSON.stringify(odd)}`);
  return files;
}

/** Runs a command to its end and passes on a request to stop. */
function run([program, ...args]: string[], out: "inherit" | 1): Promise<{ code: number; stopped: boolean }> {
  return new Promise((done, failed) => {
    // One stream for both: what is printed after the command then also stands after it.
    const child = spawn(program, args, { stdio: out === "inherit" ? "inherit" : ["ignore", out, out] });
    const stop = (signal: NodeJS.Signals): void => void child.kill(signal);
    process.on("SIGTERM", stop).on("SIGINT", stop);
    const end = (): void => void process.off("SIGTERM", stop).off("SIGINT", stop);
    child.on("error", (e) => {
      end();
      failed(e);
    });
    child.on("close", (code, signal) => {
      end();
      done({ code: code ?? 128 + (constants.signals[signal!] ?? 0), stopped: code === null });
    });
  });
}

export async function main(argv: readonly string[]): Promise<number> {
  const { command, shard } = readArguments(argv);
  if (!shard) return (await run(command, "inherit")).code;
  const taken = command.find((a) => TAKEN.includes(a.split("=")[0]));
  if (taken !== undefined) throw new Error(`${taken} cannot be used in a run that is split`);

  const root = realpathSync(process.cwd());
  const all = listTests(command, root);
  const mine = split(all, shard)[shard.i];
  process.stdout.write(`test-shard: part ${shard.i + 1} of ${shard.n}, ${mine.length} of ${all.length} test files\n`);
  // Jest without a file would run every one of them.
  if (!mine.length) {
    process.stdout.write(report(shard, all, []));
    return 0;
  }
  const work = mkdtempSync(join(tmpdir(), "test-shard-"));
  try {
    const file = join(work, "result.json");
    const { code, stopped } = await run([...command, "--json", `--outputFile=${file}`, "--runTestsByPath", ...mine.map((f) => resolve(root, f))], 1);
    if (stopped) return code;
    let ran: FileTime[] | null = null;
    try {
      ran = timesOf(readFileSync(file, "utf8"), root, mine);
    } catch {
      /* no result to read: said below */
    }
    // Without a report the part does not count as passed, whatever its exit code is.
    if (ran) process.stdout.write(`\n${report(shard, all, ran)}`);
    else say("Jest did not give a result for exactly the files of this part, so nothing is reported");
    return code;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e: Error) => {
      say(e.message);
      process.exitCode = 2;
    },
  );
}
