import { scrubMoveOutput } from "./app-move-scripts";

/** The signs a build step was killed for memory: the kernel OOM killer (SIGKILL, exit 137), Node's own heap limit, or a plain ENOMEM. */
const OOM_RE = /signal ["']?SIGKILL["']?|exit code:? 137|\bKilled\b|out of memory|JavaScript heap out of memory|ENOMEM|Cannot allocate memory/i;

export function looksOutOfMemory(output: string): boolean {
  return OOM_RE.test(output);
}

/**
 * What a failed build says in the move record: the cause first when it is recognisable (out of memory on the server that built),
 * then the last lines of the output, scrubbed of credentials. `serverName`/`memBytes` describe where the build ran.
 */
export function describeBuildFailure(output: string, where?: { serverName?: string | null; memBytes?: bigint | number | null }): string {
  const tail = scrubMoveOutput(output).trim().split("\n").slice(-6).join(" | ").slice(-300);
  if (!looksOutOfMemory(output)) return tail;
  const gb = where?.memBytes != null && Number(where.memBytes) > 0 ? ` (${(Number(where.memBytes) / 1024 ** 3).toFixed(1)} GB RAM)` : "";
  const on = where?.serverName ? ` on ${where.serverName}${gb}` : gb;
  return `the build ran out of memory${on} | ${tail}`;
}
