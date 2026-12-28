import type { Command } from "commander";
import { ApiError, type AgentFleetShape, type CleanupPreviewShape, type FleetAppRow, type FleetJobRow, type FleetServerRow, type RolloutShape, type Row } from "../client";
import { formatTable, printJson, printLine, printNote, printRow } from "../output";
import { activeClient } from "../session";
import { confirmed } from "./confirm";
import { parseMinutes } from "./deploy-wait";
import { formatPreview, jobRow, kindName, reportJobs, type NameOf } from "./fleet-jobs";
import * as rollout from "./fleet-rollout";
import { planReboots, planRestarts, rebootOne, restartOne, roundExit, runRound, stoppable, type RoundLine } from "./fleet-round";
import { filled, filterApps, pickApps, pickDue, pickServers, rebootDue, type AppFilter, type LeftOut } from "./fleet-select";

const names = (servers: FleetServerRow[]): NameOf => {
  const byId = new Map(servers.map((s) => [s.id, s.name]));
  return (id) => byId.get(id) ?? id;
};
const leftOut = (left: LeftOut[]): string[] => (left.length ? [`left out: ${left.map((l) => `${l.name} (${l.why})`).join(", ")}`] : []);
/** With `--json` on stderr, so that what was left out is never silent. */
const tellLeft = (left: LeftOut[], json?: boolean): void => leftOut(left).forEach((l) => (json ? printNote(l) : printRow(l)));
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const count = (rows: { status: string }[], status: string): number => rows.filter((r) => r.status === status).length;

export interface FleetStatus {
  servers: { total: number; online: number; offline: number; pending: number } | null;
  apps: { total: number; running: number; stopped: number; failed: number; new: number } | null;
  clusters: number | null;
  /** `notKnown`: agents on another version than the hub that it did not call old (it compares only servers you manage), or on none; null without the servers. */
  agents: { hubVersion: string; outdated: number; notKnown: number | null; hubBehind: boolean } | null;
  /** OS updates as the last check of each server found them. */
  updates: { servers: number; security: number; rebootNeeded: number; notKnown: number } | null;
  jobs: FleetJobRow[] | null;
  rollouts: RolloutShape[] | null;
  /** What could not be read; its part above is null. */
  unavailable: { part: string; error: string }[];
}

export interface FleetParts {
  servers: FleetServerRow[];
  apps: FleetAppRow[];
  clusters: unknown[];
  agents: AgentFleetShape;
  jobs: FleetJobRow[];
  rollouts: RolloutShape[];
}

/** An agent against the hub's version. The hub names the old ones only among servers the caller manages, so for any other a difference is told as it is. */
export function agentState(s: FleetServerRow, agents: AgentFleetShape): "" | "outdated" | "not known" | "another version" {
  if (agents.outdatedServerIds.includes(s.id)) return "outdated";
  if (!s.agentVersion) return "not known";
  return s.agentVersion.replace(/^v/, "") === agents.current.replace(/^v/, "") ? "" : "another version";
}

export function summarize(p: { [K in keyof FleetParts]: FleetParts[K] | null }, unavailable: FleetStatus["unavailable"], team?: string): FleetStatus {
  const servers = p.servers && (team ? p.servers.filter((s) => s.teamId === team) : p.servers);
  const apps = p.apps && (team ? p.apps.filter((a) => a.teamId === team) : p.apps);
  const mine = new Set(servers?.map((s) => s.id));
  const { agents } = p;
  const agentStates = servers && agents && servers.filter((s) => s.status !== "PENDING").map((s) => agentState(s, agents));
  const checked = servers?.filter((s) => s.patchCheck && !s.patchCheck.error);
  return {
    servers: servers && { total: servers.length, online: count(servers, "ONLINE"), offline: count(servers, "OFFLINE"), pending: count(servers, "PENDING") },
    apps: apps && { total: apps.length, running: count(apps, "RUNNING"), stopped: count(apps, "STOPPED"), failed: count(apps, "FAILED"), new: count(apps, "NEW") },
    clusters: p.clusters && p.clusters.length,
    agents: p.agents && { hubVersion: p.agents.current, outdated: servers && team ? p.agents.outdatedServerIds.filter((id) => mine.has(id)).length : p.agents.outdated, notKnown: agentStates && agentStates.filter((a) => a === "not known" || a === "another version").length, hubBehind: p.agents.hubBehind },
    updates:
      servers && checked
        ? { servers: checked.filter((s) => s.patchCheck?.count).length, security: checked.filter((s) => s.patchCheck?.security).length, rebootNeeded: checked.filter((s) => rebootDue(s) === "due").length, notKnown: servers.length - checked.length }
        : null,
    jobs: p.jobs && p.jobs.filter((j) => !j.finishedAt),
    rollouts: p.rollouts && p.rollouts.filter((r) => !rollout.rolloutOver(r) || r.status === "HALTED"),
    unavailable,
  };
}

export function formatStatus(s: FleetStatus): string[] {
  const out: string[] = [];
  const some = (parts: [number, string][]) => parts.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`).join(", ");
  const line = (what: string, total: number, parts: [number, string][]) => out.push(`${what}: ${total}${total ? ` (${some(parts)})` : ""}`);
  if (s.servers) line("servers", s.servers.total, [[s.servers.online, "online"], [s.servers.offline, "OFFLINE"], [s.servers.pending, "pending"]]);
  if (s.apps) line("apps", s.apps.total, [[s.apps.running, "running"], [s.apps.stopped, "stopped"], [s.apps.failed, "FAILED"], [s.apps.new, "new"]]);
  if (s.clusters) out.push(`clusters: ${s.clusters}`);
  if (s.agents) out.push(`agents: ${s.agents.outdated ? `${s.agents.outdated} older than the hub` : `none${s.agents.notKnown === 0 ? "" : " known to be"} older than the hub`}${s.agents.notKnown ? `, ${s.agents.notKnown} not known` : ""} (${s.agents.hubVersion})${s.agents.hubBehind ? "; a newer Tugra is out" : ""}`);
  if (s.updates) out.push(`OS updates: ${some([[s.updates.servers, "servers have some"], [s.updates.security, "of them for security"], [s.updates.rebootNeeded, "need a reboot"], [s.updates.notKnown, "not known"]]) || "none"}`);
  for (const j of s.jobs ?? []) out.push(`running: ${kindName(j.kind)} ${j.id}, ${j.done} of ${j.total}`);
  for (const r of s.rollouts ?? []) out.push(`${r.status === "HALTED" ? "HALTED" : "running"}: rollout ${r.id}, ${r.summary.succeeded} of ${r.summary.total} passed`);
  for (const u of s.unavailable) out.push(`not readable: ${u.part} (${u.error})`);
  return out;
}

/** One line per server: its agent against the hub's version, and its OS updates as the last check found them. */
export function versionRows(servers: FleetServerRow[], agents: AgentFleetShape): Row[] {
  const failed = new Map((agents.failed ?? []).map((f) => [f.serverId, f]));
  return servers.map((s) => {
    const p = s.patchCheck;
    return {
      id: s.id,
      name: s.name,
      status: s.status,
      agent: s.agentVersion ?? null,
      agentState: failed.has(s.id) ? "update failed" : agentState(s, agents),
      os: [s.os, s.osVersion].filter(Boolean).join(" ") || null,
      updates: p && !p.error ? p.count : null,
      security: p && !p.error ? p.security : null,
      rebootNeeded: rebootDue(s) === "not known" ? null : rebootDue(s) === "due",
      checkedAt: p?.checkedAt ?? null,
      checkError: p?.error ?? null,
    };
  });
}

const PATCH_NOTES = {
  "except-engine": ["The container engine is left out, so apps keep running. Services installed on the server itself may restart with their packages.", "No server is rebooted."],
  all: [
    "THE CONTAINER ENGINE IS INCLUDED: Docker restarts on every one of these servers, and with it every app and database there.",
    "One server goes first, then up to three at a time, the hub's own server last. The first problem stops it before the next group.",
    "No server is rebooted.",
  ],
};

export function planPatch(servers: FleetServerRow[], apps: FleetAppRow[], scope: keyof typeof PATCH_NOTES): string[] {
  const known = (s: FleetServerRow) => (!s.patchCheck || s.patchCheck.error || s.patchCheck.count === null ? "updates not known" : `${s.patchCheck.count} updates${s.patchCheck.security ? ` (${s.patchCheck.security} security)` : ""}`);
  const on = (s: FleetServerRow) => apps.filter((a) => a.serverId === s.id && a.status === "RUNNING").length;
  return [
    `Install the pending OS updates on ${servers.length === 1 ? "1 server" : `${servers.length} servers`}:`,
    ...servers.map((s) => `  ${s.name}: ${known(s)}, ${on(s)} running apps`),
    ...PATCH_NOTES[scope],
    "Once started it runs to its end in the hub; it cannot be stopped from here.",
  ];
}

interface ServerOptions {
  all?: boolean;
  team?: string;
  wait?: boolean;
  timeout: number;
  yes?: boolean;
  json?: boolean;
}

export function register(program: Command): void {
  const fleet = program.command("fleet").description("Many servers and apps at once: status, scans, cleanups, OS updates, reboots, restarts and rollouts");
  const onServers = (c: Command) => c.option("--all", "every server you may operate that is online").option("--team <id>", "only servers of this team", filled("--team")).option("--json", "output as JSON");
  const waits = (c: Command) =>
    c.option("--wait", "follow it; the exit code is 0 all done, 1 something failed or was left out by the hub, 2 not known").option("--timeout <minutes>", "with --wait: stop waiting after this long; the work goes on in the hub", parseMinutes, 60);
  const asks = (c: Command) => c.option("--yes", "start without being asked");

  fleet
    .command("status")
    .description("Servers, apps, agents, OS updates and what runs now, in a few lines")
    .option("--team <id>", "only this team", filled("--team"))
    .option("--json", "output as JSON")
    .action(async (opts: { team?: string; json?: boolean }) => {
      const { client } = activeClient();
      const parts = {
        servers: client.listFleetServers(),
        apps: client.listFleetApps(),
        clusters: client.requestRaw<unknown[]>("GET", `/clusters${opts.team ? `?teamId=${encodeURIComponent(opts.team)}` : ""}`),
        agents: client.getAgentFleet(),
        jobs: client.listFleetJobs(),
        rollouts: client.listRollouts({ teamId: opts.team }),
      };
      const keys = Object.keys(parts) as (keyof FleetParts)[];
      const ends = await Promise.allSettled(keys.map((k) => parts[k] as Promise<unknown>));
      const got: Record<string, unknown> = {};
      const unavailable: FleetStatus["unavailable"] = [];
      ends.forEach((e, i) => {
        got[keys[i]] = e.status === "fulfilled" ? e.value : null;
        if (e.status === "rejected") unavailable.push({ part: keys[i], error: message(e.reason) });
      });
      const first = ends[0];
      if (first.status === "rejected" && ends[1].status === "rejected") throw first.reason; // neither servers nor apps: there is nothing to sum up
      const s = summarize(got as unknown as FleetParts, unavailable, opts.team);
      if (opts.json) printJson(s);
      else for (const l of formatStatus(s)) printRow(l);
    });

  rollout
    .appFilters(fleet.command("apps"))
    .description("The apps you can see, narrowed down by the options")
    .option("--json", "output as JSON")
    .action(async (opts: AppFilter & { json?: boolean }) => {
      const { client } = activeClient();
      const { json, ...filter } = opts;
      // a token for one project reads apps but no servers: its list shows ids
      const readable = client.listFleetServers().catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 403) return [];
        throw e;
      });
      const [apps, servers] = await Promise.all([client.listFleetApps(), readable]);
      const nameOf = names(servers);
      const rows = filterApps(apps, servers, filter).map((a) => ({
        id: a.id,
        name: a.name,
        status: a.status,
        serverId: a.serverId,
        server: nameOf(a.serverId),
        clusterId: a.clusterId ?? null,
        domain: a.domain ?? null,
        tags: a.tags ?? [],
        imageUpdate: a.imageUpdate?.updateAvailable ?? false,
      }));
      if (json) return printJson(rows);
      printLine(
        formatTable(
          rows.map((r): Row => ({ ...r, tags: r.tags.join(","), imageUpdate: r.imageUpdate ? "newer image" : "" })),
          [{ key: "id", header: "ID" }, { key: "name", header: "NAME" }, { key: "status", header: "STATUS" }, { key: "server", header: "SERVER" }, { key: "domain", header: "DOMAIN" }, { key: "tags", header: "TAGS" }, { key: "imageUpdate", header: "UPDATE" }],
        ),
      );
    });

  fleet
    .command("versions")
    .description("Each server's agent and OS updates, as the last check found them (tugra fleet check looks again)")
    .option("--team <id>", "only servers of this team", filled("--team"))
    .option("--outdated", "only servers with an old agent (or one on another version than the hub), OS updates or a reboot to do, or a check that failed")
    .option("--json", "output as JSON")
    .action(async (opts: { team?: string; outdated?: boolean; json?: boolean }) => {
      const { client } = activeClient();
      const [servers, agents] = await Promise.all([client.listFleetServers(), client.getAgentFleet()]);
      const all = versionRows(opts.team ? servers.filter((s) => s.teamId === opts.team) : servers, agents);
      const rows = opts.outdated ? all.filter((r) => (r.agentState && r.agentState !== "not known") || r.updates || r.rebootNeeded || r.checkError) : all;
      if (opts.json) return printJson({ hubVersion: agents.current, hubBehind: agents.hubBehind, servers: rows });
      printLine(`hub: ${agents.current}${agents.hubBehind ? " (a newer Tugra is out)" : ""}`);
      printLine(
        formatTable(
          rows.map((r): Row => ({ ...r, updates: r.checkError ? "check failed" : (r.updates ?? "not checked"), rebootNeeded: r.rebootNeeded ? "yes" : "" })),
          [{ key: "name", header: "SERVER" }, { key: "status", header: "STATUS" }, { key: "agent", header: "AGENT" }, { key: "agentState", header: "" }, { key: "os", header: "OS" }, { key: "updates", header: "UPDATES" }, { key: "security", header: "SECURITY" }, { key: "rebootNeeded", header: "REBOOT" }, { key: "checkedAt", header: "CHECKED" }],
        ),
      );
    });

  fleet
    .command("jobs")
    .description("Your latest 20 scans, cleanups, checks and OS updates of the last week")
    .option("--json", "output as JSON")
    .action(async (opts: { json?: boolean }) => {
      const jobs = await activeClient().client.listFleetJobs();
      if (opts.json) return printJson(jobs);
      printLine(formatTable(jobs.map(jobRow), [{ key: "id", header: "ID" }, { key: "kind", header: "KIND" }, { key: "started", header: "STARTED" }, { key: "state", header: "STATE" }, { key: "progress", header: "PROGRESS" }]));
    });

  waits(fleet.command("job <id>"))
    .description("One of them, server by server; with --wait also what the servers print. Only who started it can see it")
    .option("--json", "output as JSON")
    .action(async (id: string, opts: { wait?: boolean; timeout: number; json?: boolean }) => {
      const { client } = activeClient();
      const [job, servers] = await Promise.all([client.getFleetJob(id), client.listFleetServers()]);
      // asked for by its id, a job that is over tells how it ended with or without --wait
      process.exitCode = await reportJobs(client, [job], names(servers), { ...opts, wait: opts.wait || !!job.finishedAt, timeoutMs: opts.timeout * 60_000 });
    });

  waits(onServers(fleet.command("scan [servers...]")))
    .description("Look what runs on servers (containers, sites, services). Changes nothing on them (deploy scope)")
    .action(async (refs: string[], opts: ServerOptions) => {
      const { client } = activeClient();
      const servers = await client.listFleetServers();
      const { picked, left } = pickServers(servers, refs, opts);
      tellLeft(left, opts.json);
      const job = await client.startFleetScan(picked.map((s) => s.id));
      process.exitCode = await reportJobs(client, [job], names(servers), { ...opts, timeoutMs: opts.timeout * 60_000 });
    });

  waits(onServers(fleet.command("check [servers...]")))
    .description("Ask servers for their pending OS updates. Installs nothing (deploy scope)")
    .action(async (refs: string[], opts: ServerOptions) => {
      const { client } = activeClient();
      const servers = await client.listFleetServers();
      const { picked, left } = pickServers(servers, refs, { ...opts, touches: "never-protected" });
      tellLeft(left, opts.json);
      const job = await client.startFleetCheck(picked.map((s) => s.id));
      process.exitCode = await reportJobs(client, [job], names(servers), { ...opts, timeoutMs: opts.timeout * 60_000 });
    });

  asks(waits(onServers(fleet.command("cleanup [servers...]"))))
    .description("Show what a cleanup would remove from each server, ask, and clean up (deploy scope)")
    .option("--dry-run", "only show it; removes nothing")
    .action(async (refs: string[], opts: ServerOptions & { dryRun?: boolean }) => {
      const { client } = activeClient();
      const servers = await client.listFleetServers();
      const { picked, left } = pickServers(servers, refs, { ...opts, touches: "unless-alone" });
      const looks: { server: FleetServerRow; preview?: CleanupPreviewShape; error?: string }[] = [];
      for (let i = 0; i < picked.length; i += 5)
        looks.push(...(await Promise.all(picked.slice(i, i + 5).map(async (server) => client.previewCleanup(server.id).then((preview) => ({ server, preview }), (e: unknown) => {
          if (e instanceof ApiError && (e.status === 401 || e.status === 403)) throw e; // the token or the person may not: no other server will say otherwise
          return { server, error: message(e) };
        })))));
      const ready = looks.filter((l) => l.preview);
      const failed = looks.filter((l) => l.error !== undefined);
      const plan = [...ready.flatMap((l) => formatPreview(l.server.name, l.preview as CleanupPreviewShape)), ...failed.map((l) => `${l.server.name}: left out, it could not be looked at: ${l.error}`), ...leftOut(left)];
      if (opts.dryRun) {
        if (opts.json) tellLeft(left, true);
        if (opts.json) printJson(looks.map((l) => ({ serverId: l.server.id, name: l.server.name, preview: l.preview ?? null, error: l.error ?? null })));
        else plan.forEach(printLine);
        process.exitCode = failed.length ? 1 : 0;
        return;
      }
      if (ready.length === 0) throw new Error(`nothing was cleaned up: ${failed.map((l) => `${l.server.name}: ${l.error}`).join("; ")}`);
      await confirmed([`Clean up ${ready.length === 1 ? "1 server" : `${ready.length} servers`}. What is removed cannot be brought back. The sizes are estimates:`, ...plan], opts);
      const jobs = [];
      let refused = false;
      for (const l of ready) {
        try {
          jobs.push(await client.startCleanup(l.server.id, l.preview?.volumes?.candidates.length ? l.preview.preparedAt : undefined));
        } catch (e) {
          refused = true;
          printNote(`${l.server.name}: the cleanup was not started: ${message(e)}`);
        }
      }
      if (jobs.length === 0) throw new Error("no cleanup was started");
      const code = await reportJobs(client, jobs, names(servers), { ...opts, timeoutMs: opts.timeout * 60_000, list: true });
      process.exitCode = refused || failed.length ? 1 : code;
    });

  asks(waits(onServers(fleet.command("patch [servers...]"))))
    .description("Install the pending OS updates, after asking (deploy scope). Apps keep running unless you pass --engine; never reboots")
    .option("--engine", "also update the container engine: Docker restarts, and every app on the server with it")
    .action(async (refs: string[], opts: ServerOptions & { engine?: boolean }) => {
      const { client } = activeClient();
      const [servers, apps] = await Promise.all([client.listFleetServers(), client.listFleetApps()]);
      const { picked, left } = pickServers(servers, refs, { ...opts, touches: "never-protected" });
      const scope = opts.engine ? "all" : "except-engine";
      await confirmed([...planPatch(picked, apps, scope), ...leftOut(left)], opts);
      const job = await client.startFleetPatch(picked.map((s) => s.id), scope);
      process.exitCode = await reportJobs(client, [job], names(servers), { ...opts, timeoutMs: opts.timeout * 60_000 });
    });

  const endRound = (lines: RoundLine[], json?: boolean) => {
    if (json) printJson(lines);
    process.exitCode = roundExit(lines);
  };

  asks(onServers(fleet.command("reboot [servers...]")))
    .description("Reboot servers one after another from this terminal, each only after everything on the one before is back (deploy scope)")
    .option("--needed", "every server whose last check says that an update needs a reboot, and that was not rebooted since")
    .option("--timeout <minutes>", "the longest to wait for one server", parseMinutes, 30)
    .action(async (refs: string[], opts: ServerOptions & { needed?: boolean }) => {
      const { client } = activeClient();
      const servers = await client.listFleetServers();
      if (opts.needed && refs.length) throw new Error("name the servers or pass --needed, not both");
      const needed = opts.needed ? pickDue(servers, opts.team) : null;
      if (needed && needed.due.length === 0) {
        tellLeft(needed.left, opts.json);
        if (opts.json) printJson([]);
        else printLine("no server is known to need a reboot");
        return;
      }
      const { picked, left } = pickServers(needed?.due ?? servers, refs, { all: opts.all || opts.needed, team: opts.team, touches: "unless-alone" });
      const { order, plan } = planReboots(await Promise.all(picked.map(async (server) => ({ server, preview: await client.getServerRebootPreview(server.id) }))));
      await confirmed([...plan, ...leftOut([...(needed?.left ?? []), ...left])], opts);
      const say = (l: string) => (opts.json ? undefined : printRow(l));
      endRound(await stoppable((stop) => runRound(order, (id, name) => rebootOne(client, id, name, opts.timeout * 60_000, say), stop, say)), opts.json);
    });

  asks(rollout.appFilters(fleet.command("restart [apps...]")))
    .description("Restart running apps one after another from this terminal, after asking (deploy scope)")
    .option("--all", "every running app you can see")
    .option("--json", "output as JSON")
    .action(async (refs: string[], opts: AppFilter & { all?: boolean; yes?: boolean; json?: boolean }) => {
      const { client } = activeClient();
      const { yes: _yes, json, ...filter } = opts;
      const [apps, servers] = await Promise.all([client.listFleetApps(), client.listFleetServers()]);
      const { picked, left } = pickApps(apps, servers, refs, filter);
      const { apps: running, plan } = planRestarts(picked, names(servers));
      await confirmed([...plan, ...leftOut(left)], opts);
      const say = (l: string) => (json ? undefined : printRow(l));
      endRound(await stoppable((stop) => runRound(running, (id) => restartOne(client, id), stop, say)), json);
    });

  rollout.register(fleet);
}
