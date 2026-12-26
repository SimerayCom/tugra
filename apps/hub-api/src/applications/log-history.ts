import { LOG_STORE_RETAIN_DAYS, LOG_STORE_ROOT } from "@tugra/shared";
import { shq } from "../deploy/deploy-script";

/** What a history read may ask for: a window (ISO times), a literal text to find, and how many of the newest matching lines to return. */
export interface LogHistoryQuery {
  since?: string | null;
  until?: string | null;
  q?: string | null;
  limit?: number | null;
  /** Only this container's lines: a name the last answer listed ({@link OWN_CONTAINER} is the app's own). */
  container?: string | null;
  /** Only lines inside one of these (from inclusive, to exclusive), next to the window. */
  ranges?: readonly { from: string; to: string }[] | null;
  /** Only lines written before this one's time (a time exactly as a stored line has it), next to the window: the page before an answer. */
  before?: string | null;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?Z$/;
const APP_ID_RE = /^[a-z0-9]{20,32}$/;
const CONTAINER_RE = /^(?:_|[A-Za-z0-9][A-Za-z0-9_.-]{0,99})$/;
/** How the app's own container is called where its compose members go by their names (a member's name never starts with `_`). */
export const OWN_CONTAINER = "_";
export const LOG_HISTORY_MAX_LINES = 5000;
/** At most this many bytes of whole lines leave the server: under the agent's 64 KiB output cap, which keeps the START of an output and
 *  would drop the newest lines. The newest lines that fit are kept, never a cut one. */
export const LOG_HISTORY_MAX_BYTES = 60_000;
const DEFAULT_LINES = 500;
/** Container names one answer lists at most, so that they and the lines stay under the output cap together. */
const MAX_CONTAINERS = 40;
/** Lines shown on each side of a match. */
export const LOG_CONTEXT_LINES = 10;

/** Normalise the query (the window defaults to the retention; a bad time is ignored, never sent). */
export function normaliseLogHistory(q: LogHistoryQuery, now: Date = new Date()): { since: string; until: string; text: string; limit: number } {
  const iso = (v: string | null | undefined, d: Date): string => (v && ISO_RE.test(v) ? new Date(v).toISOString() : d.toISOString());
  const since = iso(q.since, new Date(now.getTime() - LOG_STORE_RETAIN_DAYS * 86400_000));
  const until = iso(q.until, now);
  const limit = Math.min(LOG_HISTORY_MAX_LINES, Math.max(1, Math.floor(q.limit ?? DEFAULT_LINES)));
  return { since, until, text: (q.q ?? "").slice(0, 200), limit };
}

export const isStoredContainer = (v: string): boolean => CONTAINER_RE.test(v);
export const isLogTime = (v: string): boolean => ISO_RE.test(v);

/** Lists the app's day files between two days into `$files` ("<day> <path>" lines), its container names into `$dirs`, its oldest day into `$oldest`. */
function listFiles(appId: string, fromDay: string, toDay: string, container: string | null | undefined): string[] {
  if (!APP_ID_RE.test(appId)) throw new Error("bad app id");
  if (container && !isStoredContainer(container)) throw new Error("bad container name");
  return [
    "set -o pipefail",
    `R=${shq(LOG_STORE_ROOT)}`,
    `A=${shq(`tugra_${appId}`)}`,
    `C=${shq(container ?? "")}`,
    'files=""; dirs=""; count=0; oldest=""',
    'for d in "$R/$A" "$R/$A"-*; do [ -d "$d" ] || continue; n=${d##*/}; n=${n#"$A"}; n=${n#-}; [ -n "$n" ] || n=_; listed=""',
    '  for f in "$d"/*.log; do [ -f "$f" ] || continue; day=${f##*/}; day=${day%.log}',
    `    if [ -z "$listed" ]; then listed=1; count=$((count + 1)); [ "$count" -gt ${MAX_CONTAINERS} ] || dirs="$dirs $n"; fi`,
    '    [ -z "$C" ] || [ "$C" = "$n" ] || continue',
    '    if [ -z "$oldest" ] || [ "$day" \\< "$oldest" ]; then oldest="$day"; fi',
    `    if [ "$day" \\< ${shq(fromDay)} ] || [ "$day" \\> ${shq(toDay)} ]; then continue; fi; files="$files$day $f\n"; done; done`,
    'if [ -z "$dirs" ]; then echo "TUGRA_LOGSTORE_EMPTY"; exit 0; fi',
    'echo "TUGRA_LOGSTORE_CONTAINERS=${dirs# }"',
    'echo "TUGRA_LOGSTORE_OLDEST=$oldest"',
    '[ -n "$files" ] || exit 0',
  ];
}

/**
 * (the app's server, read-only) The stored log lines of one app (its own directory and its compose members' `tugra_<id>-*`), newest last:
 * the day files of the window only, each line kept when its time is inside the window and it contains the text, then the last `limit`.
 * The store writes `<RFC3339Nano> <stream> <message>` per line; RFC 3339 in UTC compares as text. The text is matched literally.
 * A few `TUGRA_LOGSTORE_…` lines come first (read with {@link parseLogHistory}); a stored line always starts with its time.
 */
export function buildLogHistoryScript(appId: string, query: LogHistoryQuery, now: Date = new Date()): string {
  const { since, until, text, limit } = normaliseLogHistory(query, now);
  const ranges = (query.ranges ?? []).map((r) => {
    if (!isLogTime(r.from) || !isLogTime(r.to)) throw new Error("bad range");
    return `($1 >= "${r.from}" && $1 < "${r.to}")`;
  });
  if (query.before && !isLogTime(query.before)) throw new Error("bad time");
  const before = query.before ? ` && $1 < "${query.before}"` : "";
  return [
    ...listFiles(appId, since.slice(0, 10), until.slice(0, 10), query.container),
    // day order (members of one day interleave by time below), then the window, the text, the newest `limit` (one more is read to know that
    // there is one), then the newest whole lines that fit in LOG_HISTORY_MAX_BYTES; a single line longer than that is skipped (never sent
    // cut) and the older ones still fill the answer. A NUL byte an app wrote is dropped: grep would take the whole log for a binary file
    `printf "$files" | sort | cut -d' ' -f2- | while read -r f; do cat "$f"; done | tr -d '\\000' \\`,
    `  | awk -v s=${shq(since)} -v u=${shq(until)} ${shq(`$1 >= s && $1 <= u${ranges.length ? ` && (${ranges.join(" || ")})` : ""}${before}`)} \\`,
    ...(text ? [`  | LC_ALL=C grep -F -- ${shq(text)} \\`] : []),
    `  | LC_ALL=C sort -s -k1,1 | tail -n ${limit + 1} \\`,
    `  | LC_ALL=C awk -v max=${LOG_HISTORY_MAX_BYTES} -v lim=${limit} '{ l[NR] = $0 } END { b = 0; c = 0; for (i = NR; i >= 1 && c < lim; i--) { n = length(l[i]) + 1; if (n > max) continue; if (b + n > max) break; b += n; c++; k[i] = 1 } print "TUGRA_LOGSTORE_MORE=" (c < NR ? 1 : 0); for (j = 1; j <= NR; j++) if (j in k) print l[j] }'`,
    "exit 0",
  ].join("\n");
}

/**
 * (the app's server, read-only) The stored lines around the one written at `at`: {@link LOG_CONTEXT_LINES} before it and as many after.
 * The day before and the day after are read too. Lines that do not fit in one answer are left out from the far ends, never cut.
 */
export function buildLogContextScript(appId: string, at: string, container?: string | null): string {
  if (!isLogTime(at)) throw new Error("bad time");
  const day = (offset: number) => new Date(Date.parse(at) + offset * 86400_000).toISOString().slice(0, 10);
  const each = (keep: string, cut: string) => `$(printf "$files" | sort | cut -d' ' -f2- | while read -r f; do tr -d '\\000' < "$f" 2>/dev/null | awk -v t=${shq(at)} '${keep}' | ${cut}; done | LC_ALL=C sort -s -k1,1 | ${cut})`;
  return [
    ...listFiles(appId, day(-1), day(1), container),
    `before=${each("$1 < t", `tail -n ${LOG_CONTEXT_LINES}`)}`,
    `after=${each("$1 >= t", `head -n ${LOG_CONTEXT_LINES + 1}`)}`,
    'nb=0; [ -z "$before" ] || nb=$(printf "%s\\n" "$before" | wc -l)',
    '{ [ -z "$before" ] || printf "%s\\n" "$before"; [ -z "$after" ] || printf "%s\\n" "$after"; } \\',
    `  | LC_ALL=C awk -v max=${LOG_HISTORY_MAX_BYTES} -v mid=$((nb + 1)) -v t=${shq(at)} '{ l[NR] = $0 } END { b = 0; lo = mid; hi = mid - 1; up = 1; down = 1; while (up || down) { if (up) { n = length(l[hi + 1]) + 1; if (hi + 1 > NR || b + n > max) up = 0; else { b += n; hi++ } } if (down) { if (lo - 1 < 1) down = 0; else { n = length(l[lo - 1]) + 1; if (b + n > max) down = 0; else { b += n; lo-- } } } } print "TUGRA_LOGSTORE_AT=" (index(l[mid], t " ") == 1 ? mid - lo : ""); for (j = lo; j <= hi; j++) print l[j] }'`,
    "exit 0",
  ].join("\n");
}

export interface LogHistoryAnswer {
  /** The lines, each ended by a newline. */
  output: string;
  /** The server keeps lines of this app (whether or not the window has some). */
  stored: boolean;
  /** More lines matched than were returned. */
  more: boolean;
  /** The containers the server keeps lines of. */
  containers: string[];
  /** The oldest day kept (YYYY-MM-DD). */
  oldestDay: string | null;
  /** For a read around a line: its place among the lines, null when that line itself is gone. */
  at: number | null;
}

/** Reads the script's own first lines off its output. Only lines before the first stored one count: an app cannot write one. */
export function parseLogHistory(raw: string): LogHistoryAnswer {
  const out: LogHistoryAnswer = { output: raw, stored: true, more: false, containers: [], oldestDay: null, at: null };
  for (;;) {
    const m = /^TUGRA_LOGSTORE_(EMPTY|CONTAINERS|OLDEST|MORE|AT)(?:=([^\n]*))?(?:\n|$)/.exec(out.output);
    if (!m) return out;
    out.output = out.output.slice(m[0].length);
    const value = m[2] ?? "";
    if (m[1] === "EMPTY") out.stored = false;
    else if (m[1] === "CONTAINERS") out.containers = value.split(" ").filter(isStoredContainer);
    else if (m[1] === "OLDEST") out.oldestDay = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
    else if (m[1] === "MORE") out.more = value === "1";
    else out.at = /^\d+$/.test(value) ? Number(value) : null;
  }
}
