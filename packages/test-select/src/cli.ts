#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config";
import { costs, prepare, readHistory, shadow, streakOf } from "./shadow";

const HELP = `test-select <command> [--suite <id>] [--memory <folder>] [--json]

  plan     say which test files a change can affect, and why; runs nothing
  shadow   run every test, and say what the selection would have run and missed
  report   sum up the shadow runs so far

  --suite    one suite of test-select.json (default: all)
  --memory   where records are kept (default: node_modules/.cache/test-select)
  --workers  Jest workers for shadow
  --json     one JSON line per suite

No command leaves a test out.
`;
const percent = (v: number): string => `${(100 * v).toFixed(1)}%`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { suite: { type: "string" }, memory: { type: "string" }, workers: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" } } });
  const [command] = positionals;
  if (values.help || positionals.length !== 1 || !["plan", "shadow", "report"].includes(command)) {
    process.stdout.write(HELP);
    return values.help ? 0 : 2;
  }
  const root = realpathSync(execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim());
  const config = loadConfig(root);
  const memory = resolve(values.memory ?? join(root, "node_modules/.cache/test-select"));
  const suites = config.suites.filter((s) => !values.suite || s.id === values.suite);
  if (!suites.length) throw new Error(`there is no suite "${values.suite}"`);
  const workers = values.workers === undefined ? undefined : Number(values.workers);
  if (workers !== undefined && !(Number.isInteger(workers) && workers > 0)) throw new Error("--workers takes a whole number above 0");
  const say = (line: string): void => void process.stdout.write(line + "\n");
  let exit = 0;
  for (const suite of suites) {
    if (command === "plan") {
      const { decisions, store } = prepare(root, config, suite, memory);
      const run = decisions.filter((d) => d.run);
      if (values.json) say(JSON.stringify({ suite: suite.id, tests: decisions.length, types: suite.types?.run ?? null, run }));
      else {
        for (const d of run) say(`${d.test}  (${d.why})`);
        const { of } = costs(store.tests);
        const full = of(store.tests.keys());
        say(`${suite.id}: ${run.length} of ${decisions.length} test files${full ? `, ${percent(of(run.map((d) => d.test)) / full)} of the last full run` : ""}${suite.types ? `; and always: ${suite.types.run}` : ""}`);
      }
    } else if (command === "shadow") {
      const r = await shadow({ root, config, suite, memory, workers, log: values.json ? undefined : say });
      if (values.json) say(JSON.stringify(r));
      else {
        for (const t of r.red) say(`red: ${t}${r.unstable.includes(t) ? " (green when run again)" : ""}`);
        for (const m of r.missed) say(`MISSED: ${m.test} (${m.why})\n  ${m.failures.join("\n  ")}`);
        say(`${r.suite}: would have run ${r.selected} of ${r.tests} test files, ${percent(r.share)} of the ${r.measure === "cpu" ? "processor time" : "time"}; missed ${r.missed.length}; ${r.neverLeftOut} can never be left out`);
        if (r.types && !r.types.ok) say(`${r.suite}: the type check failed`);
      }
      // a full run answers for its tests, with or without a selection beside it
      if (r.red.length || r.missed.length || r.types?.ok === false) exit = 1;
    } else {
      const s = streakOf(readHistory(memory, suite.id));
      if (values.json) say(JSON.stringify({ suite: suite.id, ...s }));
      else say(`${suite.id}: ${s.clean} full runs in a row missed nothing, with ${s.leftOut} test files left out in them; ${s.missed} missed in all ${s.runs} runs`);
    }
  }
  return exit;
}

main().then(
  (code) => (process.exitCode = code),
  (e: Error) => {
    process.stderr.write(`test-select: ${e.message}\n`);
    process.exitCode = 2;
  },
);
