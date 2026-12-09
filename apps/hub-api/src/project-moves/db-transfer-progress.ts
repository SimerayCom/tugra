/**
 * Row 15 of the move matrix: a big database over a slow network. The dump and the restore already run for as long as data moves and are
 * stopped only after `XFER_STALL_SEC` seconds without a single byte (backup-script.ts: a byte-counting `dd status=progress` stage in the
 * pipe and a watcher). This is what makes that visible while it runs:
 *
 *  - progress in BYTES: the byte count the pipe's own stage keeps in `/tmp/tugra-xfer.<database id>.<file>.progress` is read every few
 *    seconds on the server that runs the transfer and shown on the database's item ("2.3 GiB so far"). Never a percentage: a dump has no
 *    known size until it ends, and a host whose `dd` cannot count has no byte count at all, which is shown as nothing.
 *  - a stalled transfer says so: the watcher's `TUGRA_STALLED: no data moved for Ns` line becomes the failure's reason in words.
 */
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";

/** How often the byte count is read. */
export const XFER_POLL_MS = 10_000;

/** The same sanitising the pipe's byte-count file name goes through (backup-script.ts `xferFile`): a test pins them together. */
const nsPart = (nsId: string): string => nsId.replace(/[^A-Za-z0-9_.-]/g, "_");

/**
 * The read-only script: the newest byte-count file of this database's transfer, the last number `dd` printed in it. Prints
 * `TUGRA_XFER_BYTES <n>`, or nothing when no transfer is counting.
 */
export function xferProgressScript(nsId: string): string {
  const ns = nsPart(nsId);
  return `f=$(ls -t /tmp/tugra-xfer.${ns}.*.progress 2>/dev/null | head -n 1); [ -n "$f" ] || exit 0; n=$(tr '\\r' '\\n' < "$f" 2>/dev/null | grep -Eo '^ *[0-9]+' | tail -n 1 | tr -d ' '); echo "TUGRA_XFER_BYTES \${n:-0}"`;
}

export function parseXferBytes(output: string): number | null {
  const m = output.match(/^TUGRA_XFER_BYTES (\d+)$/m);
  return m ? Number(m[1]) : null;
}

/**
 * Reads the byte count every `intervalMs` until stopped and hands each NEW value to `onBytes`. A read that fails is skipped (the
 * transfer itself decides whether the move fails). Returns the function that stops it.
 */
export function watchTransferBytes(agentWs: Pick<AgentWsServer, "sendCommand">, serverId: string, nsId: string, onBytes: (bytes: number) => void | Promise<void>, intervalMs: number = XFER_POLL_MS): () => void {
  let stopped = false;
  let last = -1;
  const script = xferProgressScript(nsId);
  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const r = await agentWs.sendCommand(serverId, script, "backup", 15_000);
      const n = r.exitCode === 0 ? parseXferBytes(r.output) : null;
      if (n !== null && n !== last && !stopped) {
        last = n;
        await onBytes(n);
      }
    } catch {
      /* a missed read changes nothing */
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** How a failed transfer ended, as data: the move stores THIS (and words made from it), not the captured text. */
export interface TransferFailure {
  kind: "stalled";
  idleSec: number;
}

/**
 * The structured reason of a transfer the stall watcher stopped; null for any other failure. Today the only source is the watcher's marker line
 * in the run's output tail; the day the watcher reports a status of its own (the backup-size work), only this function changes.
 */
export function transferFailure(output: string | null | undefined): TransferFailure | null {
  const m = (output ?? "").match(/TUGRA_STALLED: no data moved for (\d+)s/);
  return m ? { kind: "stalled", idleSec: Number(m[1]) } : null;
}

/** The words for a {@link TransferFailure}. */
export const transferFailureText = (f: TransferFailure): string => `stalled, no data moved for ${f.idleSec}s`;

export function stallReason(output: string | null | undefined): string | null {
  const f = transferFailure(output);
  return f ? transferFailureText(f) : null;
}
