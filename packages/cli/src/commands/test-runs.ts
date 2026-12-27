import type { Command } from "commander";
import type { Row, TestPlanShape, TestRunShape, TestWorkerShape } from "../client";
import { formatTable, printError, printJson, printLine, printNote, printRow, printText } from "../output";
import { activeClient } from "../session";
import { follow, parseMinutes, type Clock } from "./deploy-wait";

/** The exit code says how the test ended, so a script needs no parsing: 0 passed, 1 failed, 2 no verdict (error, timeout, cancelled). */
export const exitCodeOf = (r: Pick<TestRunShape, "result">): number => (r.result === "PASSED" ? 0 : r.result === "FAILED" ? 1 : 2);

const seconds = (r: TestRunShape): string => (r.startedAt && r.endedAt ? `${Math.round((Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 1000)}s` : "");

export function formatRun(r: TestRunShape): string {
  const parts = [r.id, r.profileName, r.commit.slice(0, 12), r.result ?? r.state, r.reason, r.serverName, seconds(r), r.cleanup === "unverified" ? "cleanup not verified" : ""];
  return parts.filter(Boolean).join("  ");
}

export function formatPlan(p: TestPlanShape): string[] {
  return [
    `${p.profileName}: ${p.command.join(" ")}`,
    `image: ${p.image}`,
    `limits: ${p.cpuMilli / 1000} CPU, ${p.memMb} MB, ${p.timeoutSec}s`,
    p.wait ? `it would wait: ${p.wait}${p.queuedAhead ? ` (${p.queuedAhead} ahead)` : ""}` : "it would start now",
    ...p.workers.map((w) => `  ${w.name}: ${w.wait ?? "ready"}`),
    ...(p.history ? [`last ${p.history.runs} runs: median ${p.history.medianSec}s, 95% within ${p.history.p95Sec}s`] : []),
    ...(p.previous ? [`these inputs already ran: ${p.previous.result} (${p.previous.id})`] : []),
  ];
}

/** The hub names no reason for a worker that is turned off, though it gives it no run. */
export const workerRow = (w: TestWorkerShape): Row => ({
  server: w.serverName, runs: `${w.runs}/${w.maxRuns}`, cpu: `${w.usedCpuMilli / 1000}/${w.cpuMilli / 1000}`, mem: `${w.usedMemMb}/${w.memMb}`, state: w.enabled ? (w.wait ?? "ready") : "turned off",
});

/** What there is to know about a run beyond its line: how long it waited and for what, and what it used of its limits. */
export function formatUsage(r: TestRunShape): string[] {
  return [
    ...r.waits.map((w) => `waited ${w.seconds}s: ${w.reason}`),
    ...(r.memPeakMb === null ? [] : [`memory peak ${r.memPeakMb} MB of ${r.memMb} MB (sampled)`]),
    ...(r.cpuSec === null ? [] : [`CPU ${r.cpuSec}s (sampled), limit ${r.cpuMilli / 1000} CPU`]),
  ];
}

/** Ask again until there is a verdict or the time is up. A hub that restarts meanwhile is sat out: the run goes on without it. */
export function followRun(get: () => Promise<TestRunShape>, first: TestRunShape, timeoutMs: number, onChange: (r: TestRunShape) => void, clock?: Clock): Promise<TestRunShape> {
  let seen = "";
  return follow(get, first, (r) => !!r.result, timeoutMs, (r) => {
    const now = `${r.state} ${r.reason ?? ""} ${r.result ?? ""}`;
    if (now !== seen) onChange(r);
    seen = now;
  }, clock);
}

/** Follow a run and answer with its exit code. Whatever keeps the verdict from being known is 2, never the 1 of a failed test. */
export async function verdictOf(start: () => Promise<TestRunShape>, get: (id: string) => Promise<TestRunShape>, opts: { timeout?: number; json?: boolean }, clock?: Clock): Promise<number> {
  try {
    const first = await start();
    const r = await followRun(() => get(first.id), first, opts.timeout === undefined ? Infinity : opts.timeout * 60_000, (x) => (opts.json ? undefined : printRow(formatRun(x))), clock);
    if (opts.json) printJson(r);
    if (!r.result) printNote(`run ${r.id} has no verdict yet; it goes on, only the wait ended`);
    return exitCodeOf(r);
  } catch (e) {
    printError(e);
    return 2;
  }
}

interface Inputs {
  commit: string;
  digest: string;
}

export function register(program: Command): void {
  const test = program.command("test").description("Test runs: a saved profile on an exact image and commit");

  test
    .command("profiles")
    .description("The test profiles you may run")
    .option("--team <id>", "only this team")
    .option("--json", "output as JSON")
    .action(async (opts: { team?: string; json?: boolean }) => {
      const rows = await activeClient().client.listTestProfiles(opts.team);
      if (opts.json) return printJson(rows);
      printLine(formatTable(rows as Row[], [{ key: "id", header: "ID" }, { key: "name", header: "NAME" }, { key: "image", header: "IMAGE" }, { key: "priority", header: "PRIORITY" }]));
    });

  test
    .command("workers")
    .description("The servers that take test runs: their room, what is in use, and why one takes none now")
    .option("--team <id>", "only this team")
    .option("--json", "output as JSON")
    .action(async (opts: { team?: string; json?: boolean }) => {
      const rows = await activeClient().client.listTestWorkers(opts.team);
      if (opts.json) return printJson(rows);
      printLine(
        formatTable(
          rows.map(workerRow),
          [{ key: "server", header: "SERVER" }, { key: "runs", header: "RUNS" }, { key: "cpu", header: "CPU" }, { key: "mem", header: "MEMORY MB" }, { key: "state", header: "STATE" }],
        ),
      );
    });

  test
    .command("plan <profileId>")
    .description("What a run would do and whether it would wait; starts nothing")
    .requiredOption("--commit <sha>", "the full commit id")
    .requiredOption("--digest <sha256:...>", "the digest of the image to run")
    .option("--json", "output as JSON")
    .action(async (profileId: string, opts: Inputs & { json?: boolean }) => {
      const p = await activeClient().client.planTestRun({ profileId, commit: opts.commit, digest: opts.digest });
      if (opts.json) printJson(p);
      else for (const l of formatPlan(p)) printRow(l);
    });

  test
    .command("submit <profileId>")
    .description("Queue a run. With --wait: follow it; the exit code is 0 passed, 1 failed, 2 anything else")
    .requiredOption("--commit <sha>", "the full commit id")
    .requiredOption("--digest <sha256:...>", "the digest of the image to run")
    .requiredOption("--key <key>", "idempotency key: the same key is the same run, however often it is sent")
    .option("--wait", "wait for the result")
    .option("--timeout <minutes>", "with --wait: stop waiting after this long; the run goes on (default: no limit)", parseMinutes)
    .option("--json", "output as JSON")
    .action(async (profileId: string, opts: Inputs & { key: string; wait?: boolean; timeout?: number; json?: boolean }) => {
      const { client } = activeClient();
      const submit = () => client.submitTestRun({ profileId, commit: opts.commit, digest: opts.digest, idempotencyKey: opts.key });
      if (opts.wait) {
        process.exitCode = await verdictOf(submit, (id) => client.getTestRun(id), opts);
        return;
      }
      const sent = await submit();
      if (opts.json) printJson(sent);
      else printRow(formatRun(sent) + (sent.duplicate ? "  (already submitted)" : ""));
    });

  test
    .command("watch <id>")
    .description("Follow a run that was already submitted; the exit code is 0 passed, 1 failed, 2 anything else")
    .option("--timeout <minutes>", "stop waiting after this long; the run goes on (default: no limit)", parseMinutes)
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { timeout?: number; json?: boolean }) => {
      const { client } = activeClient();
      process.exitCode = await verdictOf(() => client.getTestRun(id), (x) => client.getTestRun(x), opts);
    });

  test
    .command("status <id>")
    .description("One run")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const r = await activeClient().client.getTestRun(id);
      if (opts.json) return printJson(r);
      printRow(formatRun(r));
      for (const l of formatUsage(r)) printRow(`  ${l}`);
    });

  test
    .command("results <id>")
    .description("The outcome of a run and the end of what it printed (needs a token with read:logs)")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const r = await activeClient().client.getTestRunResults(id);
      if (opts.json) return printJson(r);
      if (r.output) printText(r.output);
      printLine(`${r.result ?? "no result yet"}${r.exitCode === null ? "" : ` (exit ${r.exitCode})`}`);
    });

  test
    .command("list")
    .description("Runs, newest first")
    .option("--state <active|finished>", "only these")
    .option("--profile <id>", "only runs of this profile")
    .option("--team <id>", "only this team")
    .option("--limit <n>", "1 to 100")
    .option("--cursor <cursor>", "the runs after an earlier page; that page names it")
    .option("--json", "output as JSON")
    .action(async (opts: { state?: string; profile?: string; team?: string; limit?: string; cursor?: string; json?: boolean }) => {
      const page = await activeClient().client.listTestRuns({ state: opts.state, profileId: opts.profile, teamId: opts.team, limit: opts.limit, cursor: opts.cursor });
      if (opts.json) return printJson(page);
      if (!page.enabled) printLine("test runs are turned off on this hub, so no new one starts");
      for (const r of page.runs) printRow(formatRun(r));
      if (page.nextCursor) printLine(`more: --cursor ${page.nextCursor}`);
    });

  test
    .command("cancel <id>")
    .description("Cancel a waiting or running run")
    .option("--reason <text>", "why")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { reason?: string; json?: boolean }) => {
      const r = await activeClient().client.cancelTestRun(id, opts.reason);
      if (opts.json) printJson(r);
      else printRow(formatRun(r));
    });
}
