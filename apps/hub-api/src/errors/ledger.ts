import type { ExternalGroup } from "./connector";
import { fingerprint } from "./core/fingerprint";
import { hideHome, hidePersonal } from "./core/privacy";
import { releaseName, type Sample } from "./core/sample";
import { decide, occurred, returns, type GroupState, type Status } from "./core/state";

/** The arithmetic of what store.ts writes, without a database. */

/** One event that came in, cleaned (core/sample.ts). */
export interface Incoming {
  /** Names the event at its source: the same key twice is the same event sent twice. */
  key: string;
  /** Keeps apart what must never be one group, such as two services of an app. */
  scope: string;
  sample: Sample;
}

const DAY_MS = 86_400_000;
export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
export const asDay = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

/** The events of one group, the oldest first. */
export interface Tally {
  fingerprint: string;
  scope: string;
  events: Incoming[];
}
export function tally(incoming: readonly Incoming[]): Tally[] {
  const out = new Map<string, Tally>();
  for (const e of [...incoming].sort((a, b) => a.sample.at - b.sample.at)) {
    const { id } = fingerprint(e.sample.thrown, e.scope);
    const t = out.get(id);
    if (t) t.events.push(e);
    else out.set(id, { fingerprint: id, scope: e.scope, events: [e] });
  }
  return [...out.values()].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
}

export interface Group extends GroupState {
  firstCommit: string | null;
  lastCommit: string | null;
}
/** The group after these events, how many fell on each day, and whether it came back after it was resolved. */
export function counted<T extends Group>(g: T, events: readonly Incoming[]): { group: T; days: Map<string, number>; returned: boolean } {
  let group = g;
  let returned = false;
  const days = new Map<string, number>();
  for (const { sample } of events) {
    const next = occurred(group, sample);
    // what is known of the first and the last one goes together: a commit never stands beside the release of another event
    const first = group.count === 0 || sample.at < group.firstAt;
    const last = sample.at >= group.lastAt;
    group = { ...group, ...next.state, firstCommit: first ? sample.commit : group.firstCommit, lastCommit: last ? sample.commit : group.lastCommit };
    returned ||= next.returned;
    days.set(dayOf(sample.at), (days.get(dayOf(sample.at)) ?? 0) + 1);
  }
  return { group, days, returned };
}

/** How many examples of a group are kept, and how long the next one waits unless it is of another release. */
export const SAMPLES = 5;
const SAMPLE_EVERY_MS = 10 * 60_000;
/** Which of the events are worth keeping as examples: a flood of the same error must not write one for each. */
export function worthKeeping(have: readonly { at: number; release: string | null }[], events: readonly Incoming[]): Incoming[] {
  const heads = [...have];
  const out: Incoming[] = [];
  for (const e of events) {
    const newest = Math.max(...heads.map((h) => h.at));
    if (heads.length >= SAMPLES && e.sample.at - newest < SAMPLE_EVERY_MS && heads.some((h) => h.release === e.sample.release)) continue;
    if (out.length >= SAMPLES) out.shift();
    out.push(e);
    heads.push({ at: e.sample.at, release: e.sample.release });
  }
  return out;
}

// ---- groups of a service ----

export interface ExternalRow extends GroupState {
  externalState: string | null;
}
type Day = { day: string; count: number; people: number };

/** The time of the last event as the service says it, else the end of the last day that has one. */
export function timesOf(x: ExternalGroup, now: number): { first: number; last: number } {
  const days = x.days.map((d) => d.day).sort();
  const last = Math.min(x.lastAt ?? (days.length ? asDay(days.at(-1)!).getTime() + DAY_MS - 1 : now), now);
  return { first: Math.min(x.firstAt ?? (days.length ? asDay(days[0]!).getTime() : last), last), last };
}

/** A group of a service that is seen for the first time, before its numbers are taken over. */
export function firstRow(x: ExternalGroup, now: number): ExternalRow {
  const { first, last } = timesOf(x, now);
  return {
    status: x.state, count: 0, firstAt: first, lastAt: last, firstRelease: releaseName(x.firstRelease), lastRelease: releaseName(x.lastRelease),
    resolvedAt: x.state === "resolved" ? now : null, resolvedIn: null, returnedAt: null, externalState: x.state,
  };
}

/**
 * Takes over what the service says now. It gives the numbers of whole days, which only grow, so reading the same day again adds only what is
 * new. Its state counts when it changed there: a group that somebody resolved here stays resolved while the service still calls it open.
 */
export function takenOver(g: ExternalRow, x: ExternalGroup, had: ReadonlyMap<string, Omit<Day, "day">>, now: number): { row: ExternalRow; days: Day[]; returned: boolean } {
  let added = 0;
  let grown = "";
  const days = x.days.flatMap(({ day, ...d }) => {
    const old = had.get(day) ?? { count: 0, people: 0 };
    const next = { day, count: Math.max(old.count, d.count), people: Math.max(old.people, d.people) };
    added += next.count - old.count;
    if (next.count > old.count && day > grown) grown = day;
    return next.count === old.count && next.people === old.people ? [] : [next];
  });
  const { first, last: said } = timesOf(x, now);
  // a service that does not say when: the last day with something new tells, and an event of yesterday that arrives late is not one of today
  const last = x.lastAt !== null ? said : grown ? Math.min(asDay(grown).getTime() + DAY_MS - 1, now) : Math.min(said, g.lastAt);
  const event = { at: last, release: releaseName(x.lastRelease) };
  let row: ExternalRow = { ...g, count: g.count + added };
  if (first < g.firstAt) row = { ...row, firstAt: first, firstRelease: releaseName(x.firstRelease) };
  if (last >= g.lastAt) row = { ...row, lastAt: last, lastRelease: event.release };
  if (x.state !== g.externalState) {
    const returned = g.status === "resolved" && x.state === "open";
    return { row: { ...decide(row, x.state, now), externalState: x.state, returnedAt: returned ? last : row.returnedAt }, days, returned };
  }
  if (last > g.lastAt && returns(g, event)) return { row: { ...row, status: "open" as Status, resolvedAt: null, resolvedIn: null, returnedAt: last }, days, returned: true };
  return { row, days, returned: false };
}

/** Should the example that the service names now be read? `done`: the one that was asked for last, whatever came of it. */
export function wantsSample(have: readonly { at: number; release: string | null }[], done: string | null, x: ExternalGroup, now: number): boolean {
  if (!x.sample || x.sample === done) return false;
  return !have.some((h) => h.release === releaseName(x.lastRelease)) || now - Math.max(...have.map((h) => h.at)) > DAY_MS;
}

const cut = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);
/** Without what the database refuses in a text, and one such text would keep out all that is written with it: a zero character, half of a pair. */
export const storable = (s: string): string => s.replaceAll("\0", "").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "");
/** Texts of a service go through the same mask as an example does. */
export const cleanTitle = (s: string, max: number): string => storable(hidePersonal(hideHome(cut(s.replace(/\s+/g, " ").trim(), max))));

// ---- health ----

export const SOURCE_STATES = ["off", "waiting", "ok", "empty", "stale", "failing"] as const;
export type SourceState = (typeof SOURCE_STATES)[number];
const STALE_MS = 2 * 3_600_000;
/**
 * `waiting`: nothing was read yet. `empty`: it works, but there never was an error in it. `stale`: it used to work and nobody read it for a
 * while, which is not the same as no errors.
 */
export function stateOf(s: { appId: string | null; enabled: boolean; failure: string | null; lastEventAt: Date | null; syncedAt: Date | null; createdAt: Date }, now: number): SourceState {
  if (!s.enabled) return "off";
  if (s.appId !== null) return s.lastEventAt ? "ok" : "empty"; // it sends by itself: silence is good news or its own Observe page tells why
  if (s.failure) return "failing";
  const since = (s.syncedAt ?? s.createdAt).getTime();
  if (now - since > STALE_MS) return "stale";
  if (!s.syncedAt) return "waiting";
  return s.lastEventAt ? "ok" : "empty";
}
