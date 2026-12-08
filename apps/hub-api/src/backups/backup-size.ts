/**
 * How a backup run reports its size, and how the hub reads it back.
 *
 * The agent keeps only the FIRST 64 KB of a run's combined output and drops the rest (agent/internal/exec/exec.go), so a size printed
 * at the end of a run is lost when the run said more than that before it. Three layers keep a size from going missing:
 *   1. the scripts keep the noisy stages' stderr out of the run's output (see boundedStderr in backup-script.ts) and print the size on a
 *      line of its own, `TUGRA_BACKUP_SIZE=<bytes>` (or `TUGRA_BACKUP_SIZE=unreadable` when they could not read it), as the last thing;
 *   2. this parser takes the LAST such line and never guesses from a cut output;
 *   3. a run that still came back without a size is measured again from the stored object (buildBackupSizeScript), and when that fails too
 *      the row says why (`sizeNote`) instead of staying empty without a word.
 */
import { buildBackupSizeScript } from "./backup-script";
import { SIZE_MARKER } from "./pg-cluster";
import type { DestinationSpec } from "./destination";

export { SIZE_MARKER };

/** What the agent appends to an output it cut at its limit (agent/internal/exec/exec.go). */
export const AGENT_CUT_MARK = "…(truncated)";

/** Why a successful run has no size on its record (`sizeNote`). */
export type SizeNote = "output_cut" | "unreadable" | "not_reported";

const MARKER_LINE = new RegExp(`^${SIZE_MARKER}[= ](\\d+|unreadable)$`);

/** The marker lines of an output, in order. `null` stands for `unreadable`. */
function markers(output: string): Array<bigint | null> {
  const found: Array<bigint | null> = [];
  for (const line of output.split(/[\r\n]+/)) {
    const m = MARKER_LINE.exec(line.trim());
    if (m) found.push(m[1] === "unreadable" ? null : BigInt(m[1]));
  }
  return found;
}

/**
 * The size a run reported, or null. The LAST marker wins (a cluster backup prints its main object, then the total). With no marker an older
 * script's shape still reads — `mc stat --json` (a numeric `size`) or a bare trailing number — but never from an output the agent cut: a
 * number found in the middle of a cut output is not the size.
 */
export function parseSize(output: string): bigint | null {
  const found = markers(output);
  if (found.length) return found[found.length - 1];
  if (output.includes(AGENT_CUT_MARK)) return null;
  const text = output.trim();
  const m = text.match(/"size"\s*:\s*(\d+)/);
  if (m) return BigInt(m[1]);
  const last = text.split(/\s+/).filter(Boolean).pop();
  return last && /^\d+$/.test(last) ? BigInt(last) : null;
}

/** Why a run's own output carries no size: the script said it could not read it, the agent cut the output, or it never said. */
export function whySizeMissing(output: string): SizeNote {
  const found = markers(output);
  if (found.length) return "unreadable";
  return output.includes(AGENT_CUT_MARK) ? "output_cut" : "not_reported";
}

export interface ResolvedSize {
  sizeBytes: bigint | null;
  /** Set exactly when sizeBytes is null. */
  sizeNote: SizeNote | null;
}

/**
 * The size of a run that succeeded: from its own output, else measured again from the stored object. A size that cannot be had either way
 * comes back as null WITH the reason.
 */
export async function resolveRunSize(
  output: string,
  measure: { nsId: string; filename: string; dest: DestinationSpec; run: (script: string) => Promise<{ exitCode: number; output: string }> },
): Promise<ResolvedSize> {
  const own = parseSize(output);
  if (own !== null) return { sizeBytes: own, sizeNote: null };
  const note = whySizeMissing(output);
  const again = await measure
    .run(buildBackupSizeScript(measure.nsId, measure.filename, measure.dest))
    .then((m) => (m.exitCode === 0 ? parseSize(m.output) : null))
    .catch(() => null);
  return again !== null ? { sizeBytes: again, sizeNote: null } : { sizeBytes: null, sizeNote: note };
}
