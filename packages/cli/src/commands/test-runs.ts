import type { Command } from "commander";
import type { Row, TestPlanShape, TestRunShape } from "../client";
import { formatTable, printJson, printLine } from "../output";
import { activeClient } from "../session";

const POLL_MS = 5_000;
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

/** What there is to know about a run beyond its line: how long it waited and for what, and what it used of its limits. */
export function formatUsage(r: TestRunShape): string[] {
  return [
    ...r.waits.map((w) => `waited ${w.seconds}s: ${w.reason}`),
    ...(r.memPeakMb === null ? [] : [`memory peak ${r.memPeakMb} MB of ${r.memMb} MB (sampled)`]),
    ...(r.cpuSec === null ? [] : [`CPU ${r.cpuSec}s (sampled), limit ${r.cpuMilli / 1000} CPU`]),
  ];
}

/** Ask again until there is a verdict. */
export async function waitForResult(get: () => Promise<TestRunShape>, onChange: (r: TestRunShape) => void, sleep: () => Promise<void> = () => new Promise((r) => setTimeout(r, POLL_MS))): Promise<TestRunShape> {
  let seen = "";
  for (;;) {
    const r = await get();
    const now = `${r.state} ${r.reason ?? ""} ${r.result ?? ""}`;
    if (now !== seen) onChange(r);
    seen = now;
    if (r.result) return r;
    await sleep();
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
    .option("--json", "output as JSON")
    .action(async (opts: { json?: boolean }) => {
      const rows = await activeClient().client.listTestProfiles();
      if (opts.json) return printJson(rows);
      printLine(formatTable(rows as Row[], [{ key: "id", header: "ID" }, { key: "name", header: "NAME" }, { key: "image", header: "IMAGE" }, { key: "priority", header: "PRIORITY" }]));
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
      else for (const l of formatPlan(p)) printLine(l);
    });

  test
    .command("submit <profileId>")
    .description("Queue a run. With --wait: follow it; the exit code is 0 passed, 1 failed, 2 anything else")
    .requiredOption("--commit <sha>", "the full commit id")
    .requiredOption("--digest <sha256:...>", "the digest of the image to run")
    .requiredOption("--key <key>", "idempotency key: the same key is the same run, however often it is sent")
    .option("--wait", "wait for the result")
    .option("--json", "output as JSON")
    .action(async (profileId: string, opts: Inputs & { key: string; wait?: boolean; json?: boolean }) => {
      const { client } = activeClient();
      const sent = await client.submitTestRun({ profileId, commit: opts.commit, digest: opts.digest, idempotencyKey: opts.key });
      if (!opts.wait) return opts.json ? printJson(sent) : printLine(formatRun(sent) + (sent.duplicate ? "  (already submitted)" : ""));
      const r = await waitForResult(() => client.getTestRun(sent.id), (x) => (opts.json ? undefined : printLine(formatRun(x))));
      if (opts.json) printJson(r);
      process.exitCode = exitCodeOf(r);
    });

  test
    .command("status <id>")
    .description("One run")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const r = await activeClient().client.getTestRun(id);
      if (opts.json) return printJson(r);
      printLine(formatRun(r));
      for (const l of formatUsage(r)) printLine(`  ${l}`);
    });

  test
    .command("results <id>")
    .description("The outcome of a run and the end of what it printed (needs a token with read:logs)")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const r = await activeClient().client.getTestRunResults(id);
      if (opts.json) return printJson(r);
      if (r.output) printLine(r.output);
      printLine(`${r.result ?? "no result yet"}${r.exitCode === null ? "" : ` (exit ${r.exitCode})`}`);
    });

  test
    .command("list")
    .description("Runs, newest first")
    .option("--state <active|finished>", "only these")
    .option("--limit <n>", "1 to 100")
    .option("--json", "output as JSON")
    .action(async (opts: { state?: string; limit?: string; json?: boolean }) => {
      const page = await activeClient().client.listTestRuns({ state: opts.state, limit: opts.limit });
      if (opts.json) return printJson(page);
      for (const r of page.runs) printLine(formatRun(r));
    });

  test
    .command("cancel <id>")
    .description("Cancel a waiting or running run")
    .option("--reason <text>", "why")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { reason?: string; json?: boolean }) => {
      const r = await activeClient().client.cancelTestRun(id, opts.reason);
      if (opts.json) printJson(r);
      else printLine(formatRun(r));
    });
}
