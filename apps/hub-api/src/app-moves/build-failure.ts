import { parseFailureInfo } from "../deploy/build-cap";
import { scrubMoveOutput } from "./app-move-scripts";

/**
 * What a failed build says in the move record: the cause first when it is recognisable (out of memory on the server that built),
 * then the last lines of the output, scrubbed of credentials. `serverName`/`memBytes` describe where the build ran.
 */
export function describeBuildFailure(output: string, where?: { serverName?: string | null; memBytes?: bigint | number | null }, nonce?: string | null): string {
  const tail = scrubMoveOutput(output).trim().split("\n").slice(-6).join(" | ").slice(-300);
  // Only what the build host itself reported counts (its markers carry the build's own nonce): a "Killed" or a SIGKILL line in the build's
  // output proves nothing, a build can print them, and a process killed for memory is not always why a build failed.
  const info = parseFailureInfo(output, nonce);
  const gb = where?.memBytes != null && Number(where.memBytes) > 0 ? ` (${(Number(where.memBytes) / 1024 ** 3).toFixed(1)} GB RAM)` : "";
  const on = where?.serverName ? ` on ${where.serverName}${gb}` : gb;
  if (info.reason === "build_oom") return `the build ran out of memory${on} | ${tail}`;
  if (info.evidence === "oom_kill") return `a process was killed for memory during the build${on} | ${tail}`;
  return tail;
}
