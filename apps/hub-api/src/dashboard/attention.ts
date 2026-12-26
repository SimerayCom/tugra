import type { MonitorView } from "../monitors/monitors.service";
import { ATTENTION_KINDS, ATTENTION_MAX, ATTENTION_SEVERITY, type Attention, type AttentionItem } from "./dto";

/** From here on the lines of one kind share a row: "4 databases have no backup schedule". */
export const GROUP_FROM = 3;

/** The list from everything that was found: worst first, newest first within a kind, what the caller put off apart. */
export function buildAttention(found: AttentionItem[], snoozed: ReadonlyMap<string, Date>, now: Date): Omit<Attention, "unread"> {
  const later: AttentionItem[] = [];
  const byKind = new Map<string, AttentionItem[]>();
  const counts = { down: 0, failed: 0, at_risk: 0, heads_up: 0 };
  const seen = new Set<string>();
  for (const it of [...found].sort((a, b) => ATTENTION_KINDS.indexOf(a.kind) - ATTENTION_KINDS.indexOf(b.kind) || (b.since ?? "").localeCompare(a.since ?? "") || a.name.localeCompare(b.name))) {
    if (seen.has(it.key)) continue;
    seen.add(it.key);
    const until = snoozed.get(it.key);
    if (until && until > now) {
      later.push({ ...it, until: until.toISOString() });
      continue;
    }
    counts[ATTENTION_SEVERITY[it.kind]]++;
    byKind.set(it.kind, [...(byKind.get(it.kind) ?? []), it]);
  }
  const rows = [...byKind.values()].flatMap((items) => {
    const { kind } = items[0];
    const row = (own: AttentionItem[]) => ({ kind, severity: ATTENTION_SEVERITY[kind], total: own.length, items: own.slice(0, ATTENTION_MAX) });
    return items.length >= GROUP_FROM ? [row(items)] : items.map((i) => row([i]));
  });
  return { rows, counts, snoozed: later.slice(0, ATTENTION_MAX) };
}

type Watch = Pick<MonitorView, "id" | "name" | "type" | "metric" | "status" | "enabled" | "canWrite" | "serverId" | "thresholdPct" | "auto">;
const isDown = (m: Watch) => m.enabled && m.status === "DOWN";

/** Pings of scheduled jobs are watched by a metric monitor of no server; a hub that lists them gives them a type of their own. */
export const isPingMonitor = (m: { type: string; metric: string | null }): boolean => m.type === "HEARTBEAT" || (m.type === "METRIC" && m.metric === "HEARTBEAT");
export const isDiskMonitor = (m: { type: string; metric: string | null; serverId: string | null }): boolean => m.type === "METRIC" && m.metric === "DISK" && !!m.serverId;

/** Monitors that are down, without the two kinds that have a line of their own. `downSince`: when each outage began, where it is known. */
export function monitorItems(monitors: Watch[], downSince: ReadonlyMap<string, string>): AttentionItem[] {
  return monitors
    .filter((m) => isDown(m) && !isPingMonitor(m) && !isDiskMonitor(m))
    .map((m) => ({ key: `monitor_down:${m.id}:${downSince.get(m.id) ?? ""}`, kind: "monitor_down", id: m.id, name: m.name, since: downSince.get(m.id) ?? null, canAct: m.canWrite, ...(m.type === "METRIC" ? { outcome: "limit" } : {}) }));
}

/** What a monitor that waits for pings says about its job, on a hub that has them. */
export interface PingFacts {
  lastPingAt: string | null;
  failed: boolean;
}

/** Scheduled jobs that did not ping in time, or said they failed. */
export function pingItems(monitors: (Watch & { job?: PingFacts | null })[], downSince: ReadonlyMap<string, string>): AttentionItem[] {
  return monitors
    .filter((m) => isDown(m) && isPingMonitor(m))
    .map((m) => ({
      key: `ping_missed:${m.id}:${downSince.get(m.id) ?? m.job?.lastPingAt ?? ""}`,
      kind: "ping_missed",
      id: m.id,
      name: m.name,
      since: m.job?.lastPingAt ?? downSince.get(m.id) ?? null,
      canAct: m.canWrite,
      outcome: m.job?.failed ? "failed" : "silent",
    }));
}

/** A disk that fills up within this many days needs a look. */
export const DISK_DAYS = 14;
const DISK_CRITICAL_PCT = 90;
const DISK_FULL_PCT = 97;

/**
 * Disks close to full: by the server's own disk monitor (its warning level where it has one), or by the trend of the last days. A server
 * that is offline is left out: its last reading is old, and it has a line for being offline.
 */
export function diskItems(
  forecast: { serverId: string; usedPct: number; daysToFull: number | null }[],
  monitors: (Watch & { warnPct?: number | null })[],
  servers: { id: string; name: string; status: string; canOps: boolean }[],
): AttentionItem[] {
  return servers.flatMap((s): AttentionItem[] => {
    if (s.status !== "ONLINE") return [];
    const f = forecast.find((r) => r.serverId === s.id);
    const own = monitors.filter((m) => m.enabled && m.serverId === s.id && isDiskMonitor(m));
    const m = own.find((x) => x.auto) ?? own[0];
    const days = f?.daysToFull ?? null;
    const over = f ? f.usedPct >= (m?.warnPct ?? m?.thresholdPct ?? DISK_CRITICAL_PCT) : false;
    if (!over && !own.some(isDown) && (days === null || days > DISK_DAYS)) return [];
    // nearly full is another problem than filling up: it is shown again to someone who put the first one off
    const full = days === 0 || (f?.usedPct ?? 0) >= DISK_FULL_PCT;
    return [{ key: `disk_filling:${s.id}:${full ? "full" : "filling"}`, kind: "disk_filling", id: s.id, name: s.name, since: null, canAct: s.canOps, ...(days === null ? {} : { days: Math.ceil(days) }), ...(f ? { usedPct: Math.round(f.usedPct) } : {}) }];
  });
}
