import { createHash } from "node:crypto";

/**
 * Audit entries that count instead of repeating: reading a secret, or an attempt that was refused. An open page or a looping client does the
 * same thing hundreds of times an hour; that is one row with a number, a first and a last time (AuditService.count).
 */
export interface CountedEntry {
  actor: string;
  action: string;
  target?: string | null;
  teamId?: string | null;
  /** The API token it was done with, when the request context does not say. */
  tokenId?: string | null;
  via?: "pat" | "session";
  meta?: Record<string, unknown>;
  /** What was tried, counted apart inside the row. The keys must come from the hub's own lists, never from the request. */
  tally?: { name: string; key: string };
}

export interface CountedRow {
  actor: string;
  action: string;
  target?: string | null;
  teamId?: string | null;
  tokenId?: string | null;
  meta: Record<string, unknown>;
  bucket: string;
  count: number;
  firstAt: Date;
  lastAt: Date;
  tally?: { name: string; counts: Record<string, number> };
}

const HOUR_MS = 3_600_000;

/** One row per actor, token, action and target in each hour. Hashed: it is only ever compared. */
export function bucketKey(e: Pick<CountedEntry, "actor" | "action" | "target" | "tokenId">, at: Date): string {
  const parts = [e.action, e.target ?? "", e.actor, e.tokenId ?? "", Math.floor(at.getTime() / HOUR_MS)];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

type AddedRow = Omit<CountedRow, "tally"> & Pick<CountedEntry, "tally">;

/** Repeats are added together for this long before they are written. */
const HOLD_MS = 60_000;
/** Buckets followed at once; past it everything held is written and the list starts again. */
const MAX_BUCKETS = 5_000;

/** Writes the first entry of a bucket at once and adds up what follows, so a page that polls does not write to the log on every request. */
export class CountedQueue {
  private readonly buckets = new Map<string, CountedRow | null>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly write: (rows: CountedRow[]) => Promise<void>,
    private readonly holdMs = HOLD_MS,
  ) {}

  async add(row: AddedRow): Promise<void> {
    const next: CountedRow = { ...row, tally: row.tally && { name: row.tally.name, counts: { [row.tally.key]: row.count } } };
    if (!this.buckets.has(row.bucket)) {
      if (this.buckets.size >= MAX_BUCKETS) await this.flush();
      this.buckets.set(row.bucket, null);
      this.arm();
      return this.write([next]);
    }
    const held = this.buckets.get(row.bucket);
    this.buckets.set(row.bucket, held ? merge(held, next) : next);
  }

  /** Write what is held. A bucket nothing was added to is let go. */
  async flush(): Promise<void> {
    const rows = [...this.buckets.values()].filter((r): r is CountedRow => r !== null);
    this.buckets.clear();
    for (const r of rows) this.buckets.set(r.bucket, null);
    if (this.buckets.size >= MAX_BUCKETS) this.buckets.clear();
    if (rows.length) await this.write(rows);
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.flush().catch(() => undefined);
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush()
        .catch(() => undefined)
        .finally(() => {
          if (this.buckets.size) this.arm();
        });
    }, this.holdMs);
    this.timer.unref?.();
  }
}

function merge(a: CountedRow, b: CountedRow): CountedRow {
  const counts = { ...(a.tally?.counts ?? {}) };
  for (const [k, n] of Object.entries(b.tally?.counts ?? {})) counts[k] = (counts[k] ?? 0) + n;
  const name = a.tally?.name ?? b.tally?.name;
  return { ...a, count: a.count + b.count, lastAt: b.lastAt, ...(name ? { tally: { name, counts } } : {}) };
}

let sink: ((e: CountedEntry) => void) | null = null;

/** Where counted entries go. Set by AuditService when the hub starts; without it (a unit test) they go nowhere. */
export function setCountedSink(to: ((e: CountedEntry) => void) | null): void {
  sink = to;
}

/** Note it and go on. Never throws, never waits. */
export function noteCounted(e: CountedEntry): void {
  try {
    sink?.(e);
  } catch {
    // the log must not decide whether the request works
  }
}
