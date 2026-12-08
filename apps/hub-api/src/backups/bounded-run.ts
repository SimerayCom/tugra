/** The bounded stderr collector every backup script runs its stages through, and the size record's nonce. Pure shell text. */
import { randomBytes } from "crypto";

/**
 * The collector a stage's stderr is piped through: it reads it as it is written and keeps only what is worth reading, so a long run's
 * diagnostics are a few KB (the agent keeps the first 64 KB of a run's output; whatever comes after is lost) and nothing is ever stored on disk:
 * the first 30 lines, the last 30, how many lay between, and pg_basebackup's start and end point wherever they fell (the PITR anchor is read from
 * them). A progress meter's `\r` redraws count as lines of their own and a line is cut at 200 characters, so memory stays bounded too.
 * It always ends 0 and drains what is left of its input: a collector that failed must never change the stage's own status or make the stage
 * die of a closed pipe.
 */
export const BOUND_FN =
  `__tugra_bound() { tr '\\r' '\\n' | fold -b -w 200 | ` +
  `awk 'NF{n++;if(n<=30){print;next}if($0~/write-ahead log start point/&&sp=="")sp=$0;if($0~/write-ahead log end point/)ep=$0;r[n%30]=$0}` +
  `END{if(n>60){printf "…(%d lines omitted)\\n",n-60;if(sp!="")print sp;if(ep!="")print ep;for(i=n-29;i<=n;i++)print r[i%30]}else for(i=31;i<=n;i++)print r[i%30]}' || true; ` +
  `cat >/dev/null 2>&1 || true; return 0; }`;

/**
 * Run `cmd` (a simple command or a `{ …; }` group) with its stderr piped through {@link BOUND_FN}, its stdout untouched, and stop the script with
 * the command's own exit code when it failed. By default the excerpt is printed as it comes; `quiet` prints it only when the command failed (a
 * run of many commands, e.g. the sidecars of a cluster or the segments of a WAL batch, would otherwise fill the output with the excerpts of
 * the ones that worked). Nothing here can change the command's status: a pipe stage that ends 0 leaves the pipeline's status the command's.
 */
export function boundedRun(cmd: string, opts?: { quiet?: boolean }): string[] {
  if (opts?.quiet) {
    return [
      `__rc=0; __dg=$({ { ${cmd} 2>&1 1>&4 4>&-; } | __tugra_bound; } 4>&1) || __rc=$?`,
      `[ "$__rc" -eq 0 ] || { printf '%s\\n' "$__dg" >&2; exit "$__rc"; }`,
    ];
  }
  return [`__rc=0; { { ${cmd} 2>&1 1>&4 4>&-; } | __tugra_bound >&2; } 4>&1 || __rc=$?`, `[ "$__rc" -eq 0 ] || exit "$__rc"`];
}

/** A per-run nonce for the size record: only the script (and the hub that wrote it) knows it, so no tool's output can pass for the record. */
export function newSizeNonce(): string {
  return randomBytes(12).toString("hex");
}
