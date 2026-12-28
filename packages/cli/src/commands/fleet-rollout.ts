import type { Command } from "commander";
import type { RolloutInput, RolloutPlanShape, RolloutShape, Row, TugraClient } from "../client";
import { formatTable, printJson, printLine, printNote, printRow } from "../output";
import { activeClient } from "../session";
import { confirmed } from "./confirm";
import { follow, parseMinutes, type Clock } from "./deploy-wait";
import { filled, pickApps, type AppFilter } from "./fleet-select";

const BLOCKED: Record<string, string> = {
  swarm_unsupported: "it runs on a swarm, which a rollout cannot follow",
  deploy_gate: "its deployments wait for an approval, tests or freeze hours; deploy it on its own",
  ungated: "a failed deploy could take its running version down (--allow-ungated takes it anyway)",
  in_other_rollout: "it is in another live rollout",
};
const WARNINGS: Record<string, string> = {
  no_health_gate: "it has no health check, so only a crash counts as a failure",
  few_images: "it keeps too few images to go back to",
  auto_deploy_on: "a push can deploy it in between",
};
const HALTED: Record<string, string> = {
  manual: "a person halted it",
  wave_failed: "a wave had more failures than allowed",
  wave_no_signal: "no app of a wave was deployed",
  bake_failed: "an app that had passed was no longer healthy, or was deployed again, while it was watched",
  interrupted: "the hub restarted while a deploy ran, so its result is not known",
  initiator_lost: "the person who started it may no longer deploy one of its apps",
};
const words = (code: string): string => code.toLowerCase().replace(/_/g, " ");

export function formatRolloutPlan(p: RolloutPlanShape): string[] {
  const of = (wave: number) => p.targets.filter((t) => t.wave === wave).map((t) => t.name);
  return [
    `Deploy ${p.targets.length - p.blocked} apps again from their current source, in ${p.waveSizes.length} waves. The next wave starts only when the one before is healthy:`,
    ...p.waveSizes.map((_, i) => `  wave ${i + 1}: ${of(i).join(", ")}`),
    ...p.targets.flatMap((t) => (t.blocked ? [`cannot join: ${t.name}, ${BLOCKED[t.blocked] ?? words(t.blocked)}`] : t.warnings.map((w) => `note: ${t.name}, ${WARNINGS[w] ?? words(w)}`))),
  ];
}

export const rolloutOver = (r: Pick<RolloutShape, "status">): boolean => r.status !== "RUNNING" && r.status !== "ROLLING_BACK";

/** 0: every app has what was asked for (`goal`: the new version, or the one before). 1: not every app, or it waits halted for a person. 2: cancelled or still running. */
export function rolloutExit(r: RolloutShape, goal: "COMPLETED" | "ROLLED_BACK" = "COMPLETED"): number {
  if (!rolloutOver(r) || r.status === "CANCELLED") return 2;
  if (r.status !== goal) return 1;
  // the hub calls it rolled back also when it left an app as it is: one deployed again since, or one whose deploy was cut off
  const all = goal === "ROLLED_BACK" ? !r.targets.some((t) => t.outcome === "superseded" || t.outcome === "interrupted") : r.summary.succeeded === r.summary.total;
  return all ? 0 : 1;
}

export function formatRollout(r: RolloutShape): string[] {
  const s = r.summary;
  const back = r.status === "ROLLING_BACK" || r.status === "ROLLED_BACK" || r.status === "ROLLBACK_FAILED";
  const passed = back ? `${r.targets.filter((t) => t.status === "ROLLED_BACK").length} of ${s.total} back on the version before` : `${s.succeeded} of ${s.total} passed`;
  const target = (t: RolloutShape["targets"][number]) => `  ${t.wave + 1}  ${t.label}: ${words(t.status)}${t.outcome && t.outcome !== "passed" ? `, ${words(t.outcome)}` : ""}${t.detail ? ` (${t.detail})` : ""}`;
  return [
    `${r.id}${r.name ? `  ${r.name}` : ""}  ${words(r.status)}  wave ${Math.min(r.currentWave + 1, r.waveCount)} of ${r.waveCount}  ${passed}${s.failed ? `, ${s.failed} failed` : ""}${s.skipped + s.cancelled ? `, ${s.skipped + s.cancelled} left out` : ""}`,
    ...r.targets.map(target),
    ...(r.status === "HALTED" ? [`halted: ${HALTED[r.haltReason ?? ""] ?? words(r.haltReason ?? "not known why")}`, `go on: tugra fleet rollout resume ${r.id}   go back: tugra fleet rollout rollback ${r.id}   end it: tugra fleet rollout cancel ${r.id}`] : []),
  ];
}

/** Follow a rollout to its end or its halt and tell each app's change once. */
export async function watchRollout(client: Pick<TugraClient, "getRollout">, first: RolloutShape, opts: { timeoutMs: number; json?: boolean; goal?: "COMPLETED" | "ROLLED_BACK" }, clock?: Clock): Promise<number> {
  const say = (l: string) => (opts.json ? undefined : printRow(l));
  const seen = new Map<string, string>();
  let baking = "";
  let end = first;
  try {
    end = await follow(() => client.getRollout(first.id), first, rolloutOver, opts.timeoutMs, (r) => {
      end = r;
      for (const t of r.targets) {
        const before = seen.get(t.appId);
        seen.set(t.appId, t.status);
        if (t.status !== before && t.status !== "PENDING") say(`wave ${t.wave + 1}  ${t.label}: ${words(t.status)}${t.outcome && t.outcome !== "passed" ? `, ${words(t.outcome)}` : ""}`);
      }
      if (r.status === "RUNNING" && r.bakeUntil && r.bakeUntil !== baking) say(`wave ${r.currentWave + 1} is watched until ${r.bakeUntil}`);
      baking = r.bakeUntil ?? "";
    }, clock);
  } catch (e) {
    printNote(`rollout ${first.id} runs in the hub, but how it ends is not known: ${e instanceof Error ? e.message : String(e)}`);
    if (opts.json) printJson(end);
    return 2;
  }
  if (opts.json) printJson(end);
  else for (const l of formatRollout(end)) printRow(l);
  if (!rolloutOver(end)) printNote(`rollout ${end.id} is not finished; it goes on, only the wait ended`);
  return rolloutExit(end, opts.goal);
}

const whole = (name: string, min: number, max: number) => (v: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || v.trim() === "" || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return n;
};
export function parseSteps(v: string): number[] {
  const steps = v.split(",").map(Number);
  if (!steps.every((n, i) => Number.isInteger(n) && n > (steps[i - 1] ?? 0)) || steps[steps.length - 1] !== 100) throw new Error("--steps are growing percentages that end with 100, such as 25,50,100");
  return steps;
}

interface StartOptions extends AppFilter {
  all?: boolean;
  name?: string;
  canary?: number;
  steps?: number[];
  concurrency?: number;
  maxFailures?: number;
  bake?: number;
  allowUngated?: boolean;
  skipBlocked?: boolean;
  wait?: boolean;
  timeout: number;
  yes?: boolean;
  json?: boolean;
}

/** The apps and the settings the options ask for, and what the hub would make of them. With `--skip-blocked` the plan is made again without those that cannot join. */
async function plan(client: TugraClient, refs: string[], o: StartOptions): Promise<{ input: RolloutInput; plan: RolloutPlanShape; left: string[] }> {
  const { server, cluster, status, tag, team, search, all } = o;
  const [apps, servers] = await Promise.all([client.listFleetApps(), client.listFleetServers()]);
  const { picked, left } = pickApps(apps, servers, refs, { server, cluster, status, tag, team, search, all });
  const config = { canary: o.canary, steps: o.steps, concurrency: o.concurrency, maxFailuresPerWave: o.maxFailures, bakeSec: o.bake, allowUngated: o.allowUngated };
  let input: RolloutInput = { name: o.name, appIds: picked.map((a) => a.id), config };
  let p = await client.planRollout(input);
  const blocked = p.targets.filter((t) => t.blocked);
  if (o.skipBlocked && blocked.length && blocked.length < p.targets.length) {
    input = { ...input, appIds: p.targets.filter((t) => !t.blocked).map((t) => t.appId) };
    p = await client.planRollout(input);
  }
  const out = [...left, ...(o.skipBlocked ? blocked.map((t) => ({ name: t.name, why: BLOCKED[t.blocked as string] ?? words(t.blocked as string) })) : [])];
  return { input, plan: p, left: out.map((l) => `left out: ${l.name}, ${l.why}`) };
}

/** The options that choose apps, the same for every command that takes apps. */
export function appFilters(c: Command): Command {
  return c
    .option("--server <server>", "only apps on this server (id or name)", filled("--server"))
    .option("--cluster <id>", "only apps of this cluster", filled("--cluster"))
    .option("--status <status>", "only apps that are new, running, stopped or failed", filled("--status"))
    .option("--tag <tag>", "only apps with this tag", filled("--tag"))
    .option("--team <id>", "only apps of this team", filled("--team"))
    .option("--search <text>", "only apps with this text in the name or domain", filled("--search"));
}

export function register(fleet: Command): void {
  const rollout = fleet.command("rollout").description("Deploy many apps again in waves, each one only after the wave before is healthy");
  const choose = (c: Command) =>
    appFilters(c)
      .option("--all", "every app you can see")
      .option("--name <name>", "a name for the rollout")
      .option("--canary <n>", "apps that go first on their own (0 to 10; default 1)", whole("--canary", 0, 10))
      .option("--steps <list>", "the waves after it as growing percentages, ending with 100 (default 25,50,100)", parseSteps)
      .option("--concurrency <n>", "deploys at the same time (1 to 10; default 3)", whole("--concurrency", 1, 10))
      .option("--max-failures <n>", "failures a wave may have before the rollout halts (default 0)", whole("--max-failures", 0, 50))
      .option("--bake <seconds>", "how long a wave is watched before the next (default 60)", whole("--bake", 0, 3600))
      .option("--allow-ungated", "take apps too whose failed deploy can take the running version down (compose apps, for example)")
      .option("--skip-blocked", "leave out the apps that cannot join instead of refusing");

  choose(rollout.command("plan [apps...]"))
    .description("The waves, and which apps cannot join; starts nothing (write scope)")
    .option("--json", "output as JSON")
    .action(async (refs: string[], opts: StartOptions) => {
      const { plan: p, left } = await plan(activeClient().client, refs, opts);
      if (opts.json) {
        printJson(p);
        for (const l of left) printNote(l);
      } else for (const l of [...formatRolloutPlan(p), ...left]) printRow(l);
    });

  choose(rollout.command("start [apps...]"))
    .description("Show the waves, ask, and start (deploy and write scopes). With --wait the exit code is 0 all live, 1 halted or not all, 2 cancelled or not known")
    .option("--wait", "follow it to its end or its halt")
    .option("--timeout <minutes>", "with --wait: stop waiting after this long; the rollout goes on", parseMinutes, 180)
    .option("--yes", "start without being asked")
    .option("--json", "output as JSON")
    .action(async (refs: string[], opts: StartOptions) => {
      const { client } = activeClient();
      const { input, plan: p, left } = await plan(client, refs, opts);
      const lines = [...formatRolloutPlan(p), ...left];
      if (p.blocked) {
        for (const l of lines) printNote(l);
        throw new Error(`${p.blocked} of ${p.targets.length} apps cannot join, so nothing was started${opts.skipBlocked ? "" : " (--skip-blocked leaves them out)"}`);
      }
      await confirmed(lines, opts);
      const started = await client.createRollout(input);
      if (opts.wait) process.exitCode = await watchRollout(client, started, { timeoutMs: opts.timeout * 60_000, json: opts.json });
      else if (opts.json) printJson(started);
      else printLine(`rollout ${started.id} started; follow it with: tugra fleet rollout status ${started.id} --wait`);
    });

  rollout
    .command("list")
    .description("The latest rollouts, newest first")
    .option("--team <id>", "only this team", filled("--team"))
    .option("--live", "only those that run or are halted")
    .option("--json", "output as JSON")
    .action(async (opts: { team?: string; live?: boolean; json?: boolean }) => {
      const all = await activeClient().client.listRollouts({ teamId: opts.team });
      const rows = opts.live ? all.filter((r) => !rolloutOver(r) || r.status === "HALTED") : all;
      if (opts.json) return printJson(rows);
      printLine(
        formatTable(
          rows.map((r): Row => ({ id: r.id, name: r.name, status: words(r.status), wave: `${Math.min(r.currentWave + 1, r.waveCount)}/${r.waveCount}`, passed: `${r.summary.succeeded}/${r.summary.total}`, started: r.createdAt })),
          [{ key: "id", header: "ID" }, { key: "name", header: "NAME" }, { key: "status", header: "STATUS" }, { key: "wave", header: "WAVE" }, { key: "passed", header: "PASSED" }, { key: "started", header: "STARTED" }],
        ),
      );
    });

  rollout
    .command("status <id>")
    .description("One rollout with its apps. With --wait: follow it; exit codes as for start")
    .option("--wait", "follow it to its end or its halt")
    .option("--timeout <minutes>", "with --wait: stop waiting after this long", parseMinutes, 180)
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { wait?: boolean; timeout: number; json?: boolean }) => {
      const { client } = activeClient();
      const r = await client.getRollout(id);
      if (opts.wait) process.exitCode = await watchRollout(client, r, { timeoutMs: opts.timeout * 60_000, json: opts.json, goal: r.status === "ROLLING_BACK" || r.status === "ROLLED_BACK" ? "ROLLED_BACK" : "COMPLETED" });
      else if (opts.json) printJson(r);
      else for (const l of formatRollout(r)) printRow(l);
    });

  rollout
    .command("halt <id>")
    .description("Stop it at once: deploys that run end by themselves, no other starts until you resume (deploy scope)")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const r = await activeClient().client.rolloutAction(id, "halt");
      if (opts.json) printJson(r);
      else for (const l of formatRollout(r)) printRow(l);
    });

  const steps = [
    { action: "resume", goal: "COMPLETED", about: "Go on with a halted rollout", what: "Its failed apps of this wave are deployed again under your name, then the waves go on. If it halted while a wave was watched, it accepts that state and goes on with the next wave." },
    { action: "cancel", goal: null, about: "End a rollout for good", what: "Apps that were not reached stay as they are, a deploy that runs ends by itself, and apps that were already deployed keep the new version. This cannot be undone." },
    { action: "rollback", goal: "ROLLED_BACK", about: "Take the apps of a halted or completed rollout back to the version from before", what: "Every app it deployed goes back to the version it ran before, with today's settings and variables. Apps deployed again since then, and apps without an earlier version, are left as they are." },
  ] as const;
  for (const s of steps) {
    const c = rollout.command(`${s.action} <id>`).description(`${s.about} (deploy scope)`);
    if (s.goal) c.option("--wait", "follow it to its end or its halt").option("--timeout <minutes>", "with --wait: stop waiting after this long", parseMinutes, 180);
    c.option("--yes", "do it without being asked")
      .option("--json", "output as JSON")
      .action(async (id: string, opts: { wait?: boolean; timeout: number; yes?: boolean; json?: boolean }) => {
        const { client } = activeClient();
        const r = await client.getRollout(id);
        await confirmed([...formatRollout(r).slice(0, 1 + r.targets.length), `${s.about}. ${s.what}`], opts);
        const after = await client.rolloutAction(id, s.action);
        if (opts.wait && s.goal) process.exitCode = await watchRollout(client, after, { timeoutMs: opts.timeout * 60_000, json: opts.json, goal: s.goal });
        else if (opts.json) printJson(after);
        else for (const l of formatRollout(after)) printRow(l);
      });
  }
}
