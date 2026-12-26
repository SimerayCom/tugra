/**
 * A Jest reporter that names every skipped test, because Jest only counts them and the run stays green. On GitHub's runner a skip that
 * expected-skips.json does not list fails the run: a tool or a setting that goes missing there must not look like a pass. Elsewhere it is
 * only named, since what a machine has differs. The list is what CI is known NOT to run; each entry says what the tests are waiting for and
 * how many they are, so a new test that CI would never run has to be entered too.
 */
const { appendFileSync } = require("node:fs");
const { relative, sep } = require("node:path");

/** Compare the skipped tests of a run (`[{ file, titles, ran }]`) with the list. */
function judge(files, expected) {
  const known = [];
  const unexpected = [];
  const nowRun = [];
  for (const { file, titles } of files) {
    const e = expected[file];
    if (!titles.length) {
      if (e) nowRun.push(file);
    } else if (e && titles.length <= e.tests) known.push({ file, tests: titles.length, needs: e.needs });
    else unexpected.push({ file, titles, listed: e ? e.tests : 0 });
  }
  return { known, unexpected, nowRun };
}

function describe({ known, unexpected, nowRun }) {
  const out = [];
  const sum = known.reduce((n, k) => n + k.tests, 0);
  if (known.length) out.push(`NOT RUN here, as listed: ${sum} tests in ${known.length} files`, ...known.map((k) => `  ${k.file}: ${k.tests}, needs ${k.needs}`));
  for (const u of unexpected) {
    out.push(`SKIPPED, not listed: ${u.file}: ${u.titles.length} skipped, ${u.listed} listed`, ...u.titles.slice(0, 20).map((t) => `  ${t}`));
    if (u.titles.length > 20) out.push(`  and ${u.titles.length - 20} more`);
  }
  if (nowRun.length) out.push(`Listed as not run, but they ran: ${nowRun.join(", ")}`);
  return out;
}

class Skips {
  constructor(globalConfig, options = {}) {
    // a run narrowed to some test names skips the rest on purpose
    this.narrowed = Boolean(globalConfig.testNamePattern);
    this.root = options.root ?? process.cwd();
    this.expected = options.expected ?? {};
    this.env = options.env ?? process.env;
    this.write = options.write ?? ((s) => process.stderr.write(s));
  }

  onRunComplete(_contexts, results) {
    if (this.narrowed) return;
    const files = results.testResults.map((r) => ({
      file: relative(this.root, r.testFilePath).split(sep).join("/"),
      titles: r.testResults.filter((t) => t.status === "pending" || t.status === "disabled").map((t) => t.fullName),
    }));
    const verdict = judge(files, this.expected);
    const lines = describe(verdict);
    if (!lines.length) return;
    this.write(`\n${lines.join("\n")}\n`);
    if (this.env.GITHUB_ACTIONS !== "true") return;
    if (this.env.GITHUB_STEP_SUMMARY) appendFileSync(this.env.GITHUB_STEP_SUMMARY, `\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
    if (verdict.unexpected.length) {
      this.error = new Error("tests were skipped that jest-support/expected-skips.json does not list");
      this.write(`\nFAILED: ${this.error.message}. Give the runner what they need; list them only if CI is not meant to run them.\n`);
    }
  }

  getLastError() {
    return this.error;
  }
}

module.exports = Skips;
module.exports.judge = judge;
