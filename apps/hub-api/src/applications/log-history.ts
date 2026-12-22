import { LOG_STORE_ROOT } from "@tugra/shared";
import { shq } from "../deploy/deploy-script";

/** What a history read may ask for: a window (ISO times), a literal text to find, and how many of the newest matching lines to return. */
export interface LogHistoryQuery {
  since?: string | null;
  until?: string | null;
  q?: string | null;
  limit?: number | null;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?Z$/;
const APP_ID_RE = /^[a-z0-9]{20,32}$/;
export const LOG_HISTORY_MAX_LINES = 5000;
/** At most this many bytes of whole lines leave the server: under the agent's 64 KiB output cap, which keeps the START of an output and
 *  would drop the newest lines. The newest lines that fit are kept, never a cut one. */
export const LOG_HISTORY_MAX_BYTES = 60_000;
const DEFAULT_LINES = 500;

/** Normalise the query (the window defaults to the retention; a bad time is ignored, never sent). */
export function normaliseLogHistory(q: LogHistoryQuery, now: Date = new Date()): { since: string; until: string; text: string; limit: number } {
  const iso = (v: string | null | undefined, d: Date): string => (v && ISO_RE.test(v) ? new Date(v).toISOString() : d.toISOString());
  const since = iso(q.since, new Date(now.getTime() - 7 * 86400_000));
  const until = iso(q.until, now);
  const limit = Math.min(LOG_HISTORY_MAX_LINES, Math.max(1, Math.floor(q.limit ?? DEFAULT_LINES)));
  return { since, until, text: (q.q ?? "").slice(0, 200), limit };
}

/**
 * (the app's server, read-only) The stored log lines of one app (its own directory and its compose members' `tugra_<id>-*`), newest last:
 * the day files of the window only, each line kept when its time is inside the window and it contains the text, then the last `limit`.
 * The store writes `<RFC3339Nano> <stream> <message>` per line; RFC 3339 in UTC compares as text. The text is matched literally.
 */
export function buildLogHistoryScript(appId: string, query: LogHistoryQuery, now: Date = new Date()): string {
  if (!APP_ID_RE.test(appId)) throw new Error("bad app id");
  const { since, until, text, limit } = normaliseLogHistory(query, now);
  const fromDay = since.slice(0, 10);
  const toDay = until.slice(0, 10);
  const root = LOG_STORE_ROOT;
  return [
    "set -o pipefail",
    `R=${shq(root)}`,
    `A=${shq(`tugra_${appId}`)}`,
    'files=""',
    'for d in "$R/$A" "$R/$A"-*; do [ -d "$d" ] || continue; for f in "$d"/*.log; do [ -f "$f" ] || continue; day=$(basename "$f" .log);',
    `  if [ "$day" \\< ${shq(fromDay)} ] || [ "$day" \\> ${shq(toDay)} ]; then continue; fi; files="$files$day $f\n"; done; done`,
    'if [ -z "$files" ]; then echo "TUGRA_LOGSTORE_EMPTY"; exit 0; fi',
    // day order (members of one day interleave by time below), then the window, the text, the newest `limit`, then the newest whole lines
    // that fit in LOG_HISTORY_MAX_BYTES; a single line longer than that is skipped (never sent cut) and the older ones still fill the answer
    `printf "$files" | sort | cut -d' ' -f2- | while read -r f; do cat "$f"; done \\`,
    `  | awk -v s=${shq(since)} -v u=${shq(until)} '$1 >= s && $1 <= u' \\`,
    ...(text ? [`  | grep -F -- ${shq(text)} \\`] : []),
    `  | sort -s -k1,1 | tail -n ${limit} \\`,
    `  | LC_ALL=C awk -v max=${LOG_HISTORY_MAX_BYTES} '{ l[NR] = $0 } END { b = 0; for (i = NR; i >= 1; i--) { n = length(l[i]) + 1; if (n > max) continue; if (b + n > max) break; b += n; k[i] = 1 } for (j = 1; j <= NR; j++) if (j in k) print l[j] }'`,
    "exit 0",
  ].join("\n");
}
