import { ApiError, type FleetAppRow, type FleetServerRow, type RebootPreviewShape, type RebootStatusShape, type RebootViewShape, type TugraClient } from "../client";
import { follow, type Clock } from "./deploy-wait";
import { formatRebootStatus } from "./reboot";

/** `unknown`: it was asked for, and how it ended cannot be told. */
export interface Outcome {
  state: "done" | "failed" | "unknown";
  detail: string;
}
export interface RoundLine {
  id: string;
  name: string;
  state: Outcome["state"] | "not_started";
  detail: string;
}

/**
 * One after another, from this terminal: the next one starts only when the one before is known to be fine. The first that is not ends the
 * round, and so does the person (`stop`); what was not started is named.
 */
export async function runRound(items: { id: string; name: string }[], run: (id: string, name: string) => Promise<Outcome>, stop: { asked: boolean }, say: (line: string) => void): Promise<RoundLine[]> {
  const lines: RoundLine[] = [];
  let going = true;
  for (const { id, name } of items) {
    if (!going || stop.asked) {
      lines.push({ id, name, state: "not_started", detail: "" });
      continue;
    }
    say(`${name}: started`);
    const end = await run(id, name);
    lines.push({ id, name, ...end });
    say(`${name}: ${end.state === "unknown" ? "not known how it ended" : end.state}${end.detail ? `, ${end.detail}` : ""}`);
    going = end.state === "done";
  }
  const rest = lines.filter((l) => l.state === "not_started");
  if (rest.length) say(`the round ended here; not started: ${rest.map((l) => l.name).join(", ")}`);
  return lines;
}

/** 0: all done. 1: one failed. 2: stopped by the person, or an end that is not known. */
export function roundExit(lines: RoundLine[]): number {
  if (lines.some((l) => l.state === "failed")) return 1;
  return lines.every((l) => l.state === "done") ? 0 : 2;
}

/** The first Ctrl+C lets the running one end and starts no other; the second leaves at once. */
export async function stoppable<T>(work: (stop: { asked: boolean }) => Promise<T>): Promise<T> {
  const stop = { asked: false };
  const onSignal = () => {
    stop.asked = true;
    process.stderr.write("stopping: the one that runs now is followed to its end and no other is started (Ctrl+C again leaves at once)\n");
  };
  process.once("SIGINT", onSignal);
  try {
    return await work(stop);
  } finally {
    process.removeListener("SIGINT", onSignal);
  }
}

/** No answer, or one that a gateway or the panel gives while the hub is away: what was asked for may have happened. */
const cutOff = (e: unknown): boolean => e instanceof ApiError && ([0, 500, 502, 504].includes(e.status) || e.status >= 520);
const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function restartOne(client: Pick<TugraClient, "restartApp">, id: string): Promise<Outcome> {
  try {
    await client.restartApp(id);
    return { state: "done", detail: "" };
  } catch (e) {
    return { state: cutOff(e) ? "unknown" : "failed", detail: text(e) };
  }
}

const isThis = (r: RebootViewShape | null, id: string): r is RebootViewShape => r?.id === id;

/** Reboot one server and wait until the hub has checked what came back. Only a check without any finding is `done`. */
export async function rebootOne(client: Pick<TugraClient, "requestServerReboot" | "getServerReboot">, id: string, name: string, timeoutMs: number, say: (line: string) => void, clock?: Clock): Promise<Outcome> {
  let asked: RebootViewShape;
  try {
    asked = await client.requestServerReboot(id, { mode: "now", confirmName: name });
  } catch (e) {
    return { state: cutOff(e) ? "unknown" : "failed", detail: text(e) };
  }
  let seen = "";
  let end: RebootStatusShape;
  try {
    end = await follow<RebootStatusShape>(() => client.getServerReboot(id), { active: asked, last: null }, (s) => isThis(s.last, asked.id), timeoutMs, (s) => {
      const state = isThis(s.active, asked.id) ? s.active.state : seen;
      if (state !== seen) say(`  ${state.toLowerCase().replace(/_/g, " ")}`);
      seen = state;
    }, clock);
  } catch (e) {
    return { state: "unknown", detail: text(e) };
  }
  if (!isThis(end.last, asked.id)) return { state: "unknown", detail: "it did not finish in the time given" };
  if (end.last.result === "ok") return { state: "done", detail: "" };
  for (const l of formatRebootStatus({ active: null, last: end.last }).slice(2)) say(`  ${l}`);
  return { state: "failed", detail: `the check after the reboot says ${end.last.result ?? "nothing"}` };
}

/** What a reboot round takes down, server by server; the hub's own server goes last, because the panel goes away with it. */
export function planReboots(servers: { server: FleetServerRow; preview: RebootPreviewShape }[]): { order: FleetServerRow[]; plan: string[] } {
  const offline = servers.filter((s) => !s.preview.agentOnline).map((s) => s.server.name);
  if (offline.length) throw new Error(`the agent is offline, so the hub cannot reboot: ${offline.join(", ")}`);
  const sorted = [...servers].sort((a, b) => Number(a.preview.hostsHub) - Number(b.preview.hostsHub));
  return {
    order: sorted.map((s) => s.server),
    plan: [
      `Reboot ${sorted.length === 1 ? "1 server" : `${sorted.length} servers, one after another`}. What runs on a server is unavailable until it is back:`,
      ...sorted.map(({ server, preview: p }) => `  ${server.name}: ${p.containers} containers, ${p.domains} domains${p.hostsHub ? "; Tugra itself runs here, so the panel is away for 1 to 3 minutes" : ""}`),
      ...(sorted.length > 1 ? ["The next one starts only when everything on the one before is back. Ctrl+C ends the round after the current one."] : []),
    ],
  };
}

export function planRestarts(apps: FleetAppRow[], serverName: (id: string) => string): { apps: FleetAppRow[]; plan: string[] } {
  // a restart would start an app that somebody stopped
  const running = apps.filter((a) => a.status === "RUNNING");
  const rest = apps.filter((a) => a.status !== "RUNNING");
  if (running.length === 0) throw new Error("none of these apps is running");
  return {
    apps: running,
    plan: [
      `Restart ${running.length === 1 ? "1 app" : `${running.length} apps, one after another`}. An app is unavailable for a moment while it restarts:`,
      ...running.map((a) => `  ${a.name} on ${serverName(a.serverId)}${a.domain ? ` (${a.domain})` : ""}`),
      ...(rest.length ? [`left out, not running: ${rest.map((a) => a.name).join(", ")}`] : []),
      ...(running.length > 1 ? ["The first restart that fails ends the round. Ctrl+C ends it after the current one."] : []),
    ],
  };
}
