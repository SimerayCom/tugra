import type { Suite } from "./config";
import { describeProject, type Others } from "./detect";
import type { Decision } from "./plan";
import { costs, prepare } from "./shadow";
import { Tree } from "./tree";
import { matches } from "./util";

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
  /** Tests this answer does not speak for, those of a suite that was not asked for among them: they run as always. */
  others: Others[];
  /** Whether the test files under `run` are all test files of the project. When not, a green run of them is not a green run of all tests. */
  complete: boolean;
  /** What a green run of the selection does not say, in sentences; never empty as long as there are tests. */
  notes: string[];
}

/** The suites that were left aside because only another one was asked for. */
const aside = (suites: readonly Suite[], only: string, tree: Tree): Others[] =>
  suites.flatMap((s) => {
    const l = [...tree.files.keys()].filter((f) => matches(f, s.tests)).sort();
    return s.id === only || !l.length ? [] : [{ dir: s.dir, tests: l.length, example: l[0], why: `the suite "${s.id}" was not asked for` }];
  });

/** Says for every suite which test files the present state of the project can turn red, and why. Runs nothing but Jest's own search for test files. */
export function affected(root: string, memory: string, only?: string): Answer {
  const tree = Tree.read(root);
  const { config, others } = describeProject(root, tree);
  const suites = config.suites.filter((s) => !only || s.id === only);
  if (only && !suites.length) throw new Error(`there is no suite "${only}"; there is ${config.suites.map((s) => s.id).join(", ") || "none"}`);
  const answer = {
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
    others: only ? [...aside(config.suites, only, tree), ...others] : others,
  };
  return { ...answer, complete: !answer.others.length && !leftOut(answer.suites), notes: [...cautions(answer.suites), ...rest(answer.others)] };
}

const files = (n: number): string => `${n} test file${n === 1 ? "" : "s"}`;
const leftOut = (suites: readonly SuiteAnswer[]): number => suites.reduce((n, s) => n + s.tests - s.run.length, 0);

/** What a green run of the tests to run does not say. */
function cautions(suites: readonly SuiteAnswer[]): string[] {
  const out: string[] = [];
  const left = leftOut(suites);
  if (left) out.push(`These are not all tests: ${left} of ${files(suites.reduce((n, s) => n + s.tests, 0))} ${left === 1 ? "is" : "are"} left out. When the others pass, the affected tests passed, not all tests.`);
  for (const s of suites)
    out.push(
      s.types
        ? `The type check of ${s.suite} is not one of the tests, and a type error does not show in them. Run it as well, in ${s.types.dir}: ${s.types.run}`
        : `No type check is described for ${s.suite}. If the project has one, such as tsc, run it as well.`,
    );
  return out;
}
const rest = (others: readonly Others[]): string[] => (others.length ? [`Other tests of the project are not looked at here and have to run as always: ${others.map((o) => `${o.dir} (${o.tests ? files(o.tests) : "Jest"}; ${o.why})`).join(", ")}`] : []);
const FEW = 10;

/** The answer for a person: what to run, grouped by the reason, the one that concerns most tests first. */
export function render({ suites, others }: Pick<Answer, "suites" | "others">, { full = false, command = "test-select" } = {}): string {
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
    out.push("These tests are not looked at here, so run them as you always do:");
    for (const o of others) out.push(`  ${o.dir}: ${o.tests ? `${files(o.tests)}, such as ${o.example}` : "Jest"} (${o.why})`);
  }
  const notes = cautions(suites);
  if (notes.length) out.push("", ...notes);
  if (!out.length) out.push("No test files were found in this project.");
  return out.join("\n");
}
