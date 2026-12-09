/**
 * How a backup run reports its size, and how the hub reads it back.
 *
 * The agent keeps only the FIRST 64 KB of a run's combined output and drops the rest (agent/internal/exec/exec.go), so a size printed
 * at the end of a run is lost when the run said more than that before it. The layers that keep a size from going missing or wrong:
 *   1. the scripts pipe every noisy stage's stderr through a bounded collector (bounded-run.ts) and print the size as ONE record, the last thing
 *      they say: `TUGRA_BACKUP_SIZE.<nonce>=<bytes>`, or `=unreadable`. The nonce is made by the hub for this run and written into the script, so
 *      nothing a tool prints can pass for the record;
 *   2. the parser takes the record of ITS nonce, and never reads a size from an output the agent cut;
 *   3. a run that came back without a size (cut, unreadable, absent) is measured again from the stored object, in the mode of the first
 *      measurement (the main object, plus `<file>.d/` for a Postgres logical backup only), and when that fails too the row says why (`sizeNote`).
 */
import { buildBackupSizeScript, newSizeNonce } from "./backup-script";
import { SIZE_MARKER } from "./pg-cluster";
import type { DestinationSpec } from "./destination";

export { SIZE_MARKER, newSizeNonce };

/** What the agent appends to an output it cut at its limit (agent/internal/exec/exec.go). */
export const AGENT_CUT_MARK = "…(truncated)";

/** Why a successful run has no size on its record (`sizeNote`). */
export type SizeNote = "output_cut" | "unreadable" | "not_reported";

/** The records of an output, in order: bytes, or null for `unreadable`. With a nonce only its own records count; without one, the plain `TUGRA_BACKUP_SIZE=` / ` ` form. */
function records(output: string, nonce?: string): Array<bigint | null> {
  const re = nonce ? new RegExp(`^${SIZE_MARKER}\\.${nonce}=(\\d+|unreadable)$`) : new RegExp(`^${SIZE_MARKER}[= ](\\d+|unreadable)$`);
  const found: Array<bigint | null> = [];
  for (const line of output.split(/[\r\n]+/)) {
    const m = re.exec(line.trim());
    if (m) found.push(m[1] === "unreadable" ? null : BigInt(m[1]));
  }
  return found;
}

/**
 * The size a run reported, or null. The LAST record wins. With a nonce (every run the hub starts itself) only a record carrying it counts and
 * nothing else is read; without one (older callers) an older output shape still reads — `mc stat --json` (a numeric `size`) or a bare trailing
 * number. Neither is ever read from an output the agent cut: a number found in the middle of a cut output is not the size.
 */
export function parseSize(output: string, nonce?: string): bigint | null {
  if (output.includes(AGENT_CUT_MARK)) return null;
  const found = records(output, nonce);
  if (found.length) return found[found.length - 1];
  if (nonce) return null;
  const text = output.trim();
  const m = text.match(/"size"\s*:\s*(\d+)/);
  if (m) return BigInt(m[1]);
  const last = text.split(/\s+/).filter(Boolean).pop();
  return last && /^\d+$/.test(last) ? BigInt(last) : null;
}

/** Why a run's own output carries no size: the output was cut, the script said it could not read it, or it never said. */
export function whySizeMissing(output: string, nonce?: string): SizeNote {
  if (output.includes(AGENT_CUT_MARK)) return "output_cut";
  return records(output, nonce).length ? "unreadable" : "not_reported";
}

export interface ResolvedSize {
  sizeBytes: bigint | null;
  /** Set exactly when sizeBytes is null. */
  sizeNote: SizeNote | null;
}

/**
 * The size of a run that succeeded: from its own record, else measured again from the stored object. A size that cannot be had either way
 * comes back as null WITH the reason. A cut output is never trusted, whatever record it holds: it is measured again.
 * `cluster` is the mode of the first measurement (see buildBackupSizeScript): only a Postgres logical backup counts its `<file>.d/` sidecars.
 */
export async function resolveRunSize(
  output: string,
  measure: {
    nsId: string;
    filename: string;
    dest: DestinationSpec;
    /** The nonce written into the run's script. */
    nonce?: string;
    cluster: boolean;
    localRoot?: string;
    run: (script: string) => Promise<{ exitCode: number; output: string }>;
  },
): Promise<ResolvedSize> {
  const own = parseSize(output, measure.nonce);
  if (own !== null) return { sizeBytes: own, sizeNote: null };
  const note = whySizeMissing(output, measure.nonce);
  const fresh = newSizeNonce();
  const again = await measure
    .run(buildBackupSizeScript(measure.nsId, measure.filename, measure.dest, { cluster: measure.cluster, nonce: fresh, localRoot: measure.localRoot }))
    .then((m) => (m.exitCode === 0 ? parseSize(m.output, fresh) : null))
    .catch(() => null);
  return again !== null ? { sizeBytes: again, sizeNote: null } : { sizeBytes: null, sizeNote: note };
}
