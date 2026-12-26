import { describeProject, type Others } from "./detect";
import type { Decision } from "./plan";
import { costs, prepare } from "./shadow";
import { Tree } from "./tree";

export interface SuiteAnswer {
  suite: string;
  dir: string;
  tests: number;
  run: Pick<Decision, "test" | "why">[];
  /** The one reason why every test has to run, when there is one. */
  all: string | null;
  /** Part of the last full run that the tests to run took; null when there is none to compare with or one of them is new. */
  share: number | null;
  last: { at: string; commit: string | null } | null;
  /** The type check that belongs to the selection and has to run every time. */
  types: { run: string; dir: string } | null;
}
export interface Answer {
  suites: SuiteAnswer[];
  /** Tests this tool does not look at: nothing is known about them, so they run as always. */
  others: Others[];
}

/** Says for every suite which test files the present state of the project can turn red, and why. Runs nothing but Jest's own search for test files. */
export function affected(root: string, memory: string, only?: string): Answer {
  const tree = Tree.read(root);
  const { config, others } = describeProject(root, tree);
  const suites = config.suites.filter((s) => !only || s.id === only);
  if (only && !suites.length) throw new Error(`there is no suite "${only}"; there is ${config.suites.map((s) => s.id).join(", ") || "none"}`);
  return {
    suites: suites.map((s) => {
      const { decisions, store } = prepare(root, config, s, memory, tree);
      const run = decisions.filter((d) => d.run).map(({ test, why }) => ({ test, why }));
      const { of } = costs(store.tests);
      const full = of(store.tests.keys());
      return {
        suite: s.id,
        dir: s.dir,
        tests: decisions.length,
        run,
        all: decisions.length > 0 && run.length === decisions.length && run.every((r) => r.why === run[0].why) ? run[0].why : null,
        share: full && run.every((r) => store.tests.has(r.test)) ? of(run.map((r) => r.test)) / full : null,
        last: store.last,
        types: s.types ?? null,
      };
    }),
    others: only ? [] : others,
  };
}

const files = (n: number): string => `${n} test file${n === 1 ? "" : "s"}`;
const FEW = 10;

/** The answer for a person: what to run, grouped by the reason, the one that concerns most tests first. */
export function render({ suites, others }: Answer, { full = false, command = "test-select" } = {}): string {
  const out: string[] = [];
  for (const s of suites) {
    if (out.length) out.push("");
    const where = s.dir === "." ? s.suite : `${s.suite} (${s.dir})`;
    if (s.all !== null) out.push(`${where}: run all ${files(s.tests)}`, `  because ${s.all}`);
    else if (!s.run.length) out.push(`${where}: none of ${files(s.tests)} can be affected`);
    else out.push(`${where}: ${s.run.length} of ${files(s.tests)} can be affected${s.share === null ? "" : `, ${(100 * s.share).toFixed(1)}% of the time of a full run`}`);
    if (s.all === null) {
      const by = new Map<string, string[]>();
      for (const { test, why } of s.run) by.set(why, [...(by.get(why) ?? []), test]);
      for (const [why, tests] of [...by].sort((a, b) => b[1].length - a[1].length)) {
        out.push(`  ${why}`);
        const shown = full ? tests : tests.slice(0, FEW);
        for (const t of shown) out.push(`    ${t}`);
        if (tests.length > shown.length) out.push(`    and ${tests.length - shown.length} more (--full lists them)`);
      }
    }
    if (s.types) out.push(`  and always, in ${s.types.dir}: ${s.types.run}`);
    if (s.last) out.push(`  compared with the full run of ${s.last.at.slice(0, 16).replace("T", " ")} UTC${s.last.commit ? ` at ${s.last.commit.slice(0, 9)}` : ""}`);
    else out.push(`  Run "${command} shadow" once: it runs every test and remembers, on this machine only, what each one used.`);
  }
  if (others.length) {
    if (out.length) out.push("");
    out.push("Nothing is known about these tests, so run them as you always do:");
    for (const o of others) out.push(`  ${o.dir}: ${o.tests ? `${files(o.tests)}, such as ${o.example}` : "Jest"} (${o.why})`);
  }
  if (!out.length) out.push("No test files were found in this project.");
  return out.join("\n");
}
