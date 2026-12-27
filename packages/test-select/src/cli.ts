#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { affected, render } from "./affected";
import { describeProject } from "./detect";
import { firstLine, readHistory, shadow, streakOf } from "./shadow";
import { Tree } from "./tree";
import { sha } from "./util";

const HELP = `test-select <command> [options]

  affected   say which test files your changes can affect, and why; runs no test
  shadow     run every test, remember what each one used, and say what the selection would have missed
  report     sum up the shadow runs so far

  --suite <id>       only this suite; the tests of the others are still named, as they have to run too
  --memory <folder>  where the records are kept
  --workers <n>      Jest workers for shadow
  --full             list every test file, however many there are
  --json             the answer for a program

Whatever cannot be told for sure counts as affected. There is no option that changes this.
The answer is a selection: a green run of it is not a green run of all tests, and the type check has to run besides it.
Nothing leaves this machine. No command leaves a test out: which ones to run is up to you.
`;
const COMMANDS = ["affected", "shadow", "report"];
/** An error that is about how the command was called, not about the project. */
class Usage extends Error {}

function projectRoot(): string {
  try {
    return realpathSync(execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim());
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Git was not found; it is needed to know the files of the project");
    throw new Error(`${process.cwd()} is not in a Git repository; the files of a project are known from Git`);
  }
}
/** Beside the installed packages, which Git ignores; for a project without them in the user's own cache, never among its files. */
function defaultMemory(root: string): string {
  if (existsSync(join(root, "node_modules"))) return join(root, "node_modules/.cache/test-select");
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "test-select", sha(root));
}

function options() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { suite: { type: "string" }, memory: { type: "string" }, workers: { type: "string" }, full: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help) return null;
    if (positionals.length !== 1) throw new Usage(positionals.length ? "one command at a time" : "a command is missing");
    if (!COMMANDS.includes(positionals[0])) throw new Usage(`there is no command "${positionals[0]}"`);
    const workers = values.workers === undefined ? undefined : Number(values.workers);
    if (workers !== undefined && !(Number.isInteger(workers) && workers > 0)) throw new Usage("--workers takes a whole number above 0");
    return { ...values, command: positionals[0], workers };
  } catch (e) {
    throw e instanceof Usage ? e : new Usage(firstLine(e));
  }
}
const say = (line: string): void => void process.stdout.write(line + "\n");

async function main(): Promise<number> {
  const o = options();
  if (!o) {
    process.stdout.write(HELP);
    return 0;
  }
  const root = projectRoot();
  const memory = resolve(o.memory ?? defaultMemory(root));
  if (o.command === "affected") {
    const answer = affected(root, memory, o.suite);
    say(o.json ? JSON.stringify(answer) : render(answer, { full: o.full }));
    return 0;
  }
  const { config, others } = describeProject(root, Tree.read(root));
  const suites = config.suites.filter((s) => !o.suite || s.id === o.suite);
  if (!suites.length) throw new Error(o.suite ? `there is no suite "${o.suite}"; there is ${config.suites.map((s) => s.id).join(", ") || "none"}` : `no Jest tests were found${others.length ? `; ${others[0].dir}: ${others[0].why}` : ""}`);
  let exit = 0;
  for (const suite of suites) {
    if (o.command === "shadow") {
      const r = await shadow({ root, config, suite, memory, workers: o.workers, log: o.json ? undefined : say });
      if (o.json) say(JSON.stringify(r));
      else {
        for (const t of r.red) say(`red: ${t}${r.unstable.includes(t) ? " (green when run again)" : ""}`);
        for (const m of r.missed) say(`MISSED: ${m.test} (${m.why})\n  ${m.failures.join("\n  ")}`);
        say(`${r.suite}: would have run ${r.selected} of ${r.tests} test files, ${(100 * r.share).toFixed(1)}% of the ${r.measure === "cpu" ? "processor time" : "time"}; missed ${r.missed.length}; ${r.neverLeftOut} can never be left out`);
        if (r.types && !r.types.ok) say(`${r.suite}: the type check failed`);
      }
      // a full run answers for its tests, with or without a selection beside it
      if (r.red.length || r.missed.length || r.types?.ok === false) exit = 1;
    } else {
      const s = streakOf(readHistory(memory, suite.id));
      if (o.json) say(JSON.stringify({ suite: suite.id, ...s }));
      else say(`${suite.id}: ${s.clean} full runs in a row missed nothing, with ${s.leftOut} test files left out in them; ${s.missed} missed in all ${s.runs} runs`);
    }
  }
  return exit;
}

main().then(
  (code) => (process.exitCode = code),
  (e: Error) => {
    process.stderr.write(`test-select: ${e.message}\n`);
    process.stderr.write(e instanceof Usage ? `\n${HELP}` : process.argv.includes("affected") ? "Nothing was compared, so run all your tests.\n" : "");
    process.exitCode = 2;
  },
);
