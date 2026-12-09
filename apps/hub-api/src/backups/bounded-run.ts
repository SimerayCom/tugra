/** The bounded stderr collector every backup script runs its stages through, and the size record's nonce. Pure shell text. */
import { randomBytes } from "crypto";

/**
 * The collector a stage's stderr is piped through: it reads it as it is written and keeps only what is worth reading, so a long run's
 * diagnostics are a few KB (the agent keeps the first 64 KB of a run's output; whatever comes after is lost) and nothing is ever stored on disk.
 * On ITS stderr it prints an excerpt: the first 30 lines, the last 30 and how many lay between (a progress meter's `\r` redraws count as lines of
 * their own, a line is cut at 200 characters, so memory stays bounded too). On ITS stdout it prints, apart from the excerpt, the lines that must not
 * be lost wherever they fell: pg_basebackup's start and end point (the PITR anchor). The caller keeps the two apart.
 * It always ends 0 and drains what is left of its input: a collector that failed must never change the stage's own status or make the stage
 * die of a closed pipe.
 */
export const BOUND_FN =
  `__tugra_bound() { tr '\\r' '\\n' | fold -b -w 200 | ` +
  `awk 'NF{n++;if($0~/write-ahead log start point/&&sp=="")sp=$0;if($0~/write-ahead log end point/)ep=$0;if(n<=30){print>"/dev/stderr";next}r[n%30]=$0}` +
  `END{if(n>60){printf "…(%d lines omitted)\\n",n-60>"/dev/stderr";for(i=n-29;i<=n;i++)print r[i%30]>"/dev/stderr"}else for(i=31;i<=n;i++)print r[i%30]>"/dev/stderr";if(sp!="")print sp;if(ep!="")print ep}' || true; ` +
  `cat >/dev/null 2>&1 || true; return 0; }`;

/**
 * Run `cmd` (a simple command or a `{ …; }` group — always an upload sink here, whose stdout carries nothing and is dropped, so a noisy client can
 * neither crowd out what the script says after it nor grow a buffer) with its stderr piped through {@link BOUND_FN}, and stop the script with the
 * command's own exit code when it failed. By default the excerpt is printed as it comes, and the collector's key lines (the PITR anchor) after
 * it; `quiet` keeps the excerpt in a bounded variable and prints it only when the command failed (a run of many commands, e.g. the sidecars of a
 * cluster or the segments of a WAL batch, would otherwise fill the output with the excerpts of the ones that worked). Nothing here can change the
 * command's status: the collector always ends 0, so the pipeline's status (pipefail) is the command's.
 */
export function boundedRun(cmd: string, opts?: { quiet?: boolean }): string[] {
  if (opts?.quiet) {
    return [
      `__rc=0; __dg=$({ ${cmd} 2>&1 1>/dev/null; } | __tugra_bound 2>&1 1>/dev/null) || __rc=$?`,
      `[ "$__rc" -eq 0 ] || { printf '%s\\n' "$__dg" >&2; exit "$__rc"; }`,
    ];
  }
  return [
    `__rc=0; __key=$({ ${cmd} 2>&1 1>/dev/null; } | __tugra_bound) || __rc=$?`,
    `[ -z "$__key" ] || printf '%s\\n' "$__key"`,
    `[ "$__rc" -eq 0 ] || exit "$__rc"`,
  ];
}

/** A per-run nonce for the size record: only the script (and the hub that wrote it) knows it, so no tool's output can pass for the record. */
export function newSizeNonce(): string {
  return randomBytes(12).toString("hex");
}
