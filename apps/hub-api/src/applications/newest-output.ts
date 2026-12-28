/**
 * Keeping the END of a log. An agent keeps the first 64 KiB a command prints and drops the rest, so the last lines of a talkative app, the
 * ones that say why it fails, never reached the hub: a log command hands over only its last bytes instead.
 */

/** Under the agent's 64 KiB, so that it never cuts the answer itself. */
export const LOG_OUTPUT_BYTES = 60_000;

/** What an agent puts at the end of an output it cut. */
export const AGENT_CUT_MARK = "\n…(truncated)";

/** The same command, printing only the last LOG_OUTPUT_BYTES of its output; its exit code stays the command's own. */
export function newestOutputScript(script: string): string {
  return `set -o pipefail; {\n${script}\n} 2>&1 | tail -c ${LOG_OUTPUT_BYTES}`;
}

/** The output of such a command without the half line it may start with: half of a secret value could not be recognised and hidden. */
export function wholeLines(output: string): string {
  if (Buffer.byteLength(output, "utf8") < LOG_OUTPUT_BYTES) return output;
  const end = output.indexOf("\n");
  return end < 0 ? "" : output.slice(end + 1);
}

/** The newest lines of a text that fit in `maxChars`, oldest first, and whether older ones were left out. */
export function newestLines(text: string, maxChars = 65_536): { lines: string[]; truncated: boolean } {
  const all = text.replace(/\n$/, "");
  const lines = all ? all.split("\n") : [];
  let size = 0;
  let from = lines.length;
  while (from > 0 && size + lines[from - 1]!.length + 1 <= maxChars) size += lines[--from]!.length + 1;
  // a single line over the limit is still worth its beginning
  if (from === lines.length && from > 0) return { lines: [lines[from - 1]!.slice(0, maxChars)], truncated: true };
  return { lines: lines.slice(from), truncated: from > 0 };
}
