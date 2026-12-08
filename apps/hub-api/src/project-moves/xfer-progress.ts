/**
 * Progress of a dump or restore a project move waits on (pure helpers and a watcher). The dump and the restore scripts count the bytes that
 * pass their `dd status=progress` stage in a file on the host that runs them (`/tmp/tugra-xfer.<db id>.<object>.progress`, see
 * backup-script.ts). The hub cannot see inside a running command, so a watcher reads that file with a second, short command every few
 * seconds and hands the number on. Bytes are bytes that moved; a total is given only where it is known exactly. No percentage is invented.
 */

const plain = (v: string): string => v.replace(/[^A-Za-z0-9_.-]/g, "_");

/**
 * Lines that print `TUGRA_XFER_BYTES <n>`: the bytes so far over every counted stage of the database's transfer. A dd that finished leaves a
 * summary line ("records out"); the stages that follow each start from zero, so finished stages are summed with the running one.
 */
export function progressProbeLines(nsId: string): string[] {
  return [
    `__sum=0`,
    `for __f in /tmp/tugra-xfer.${plain(nsId)}.*.progress; do [ -f "$__f" ] || continue; __n=$(tr '\\r' '\\n' < "$__f" 2>/dev/null | awk '/records out/ { tot += last; last = 0; next } /^ *[0-9]+ bytes/ { last = $1 } END { print tot + last }'); __sum=$((__sum + \${__n:-0})); done`,
    `echo "TUGRA_XFER_BYTES $__sum"`,
  ];
}

export function parseProgress(output: string): number | null {
  const m = /TUGRA_XFER_BYTES (\d+)/.exec(output);
  return m ? Number(m[1]) : null;
}

export interface WatchDeps {
  agentWs: { sendCommand(serverId: string, command: string, capability: "backup", timeoutMs: number): Promise<{ exitCode: number; output: string }> };
}

export interface Watch {
  /** Stop looking and wait for a look in flight (nothing is reported after this resolves). */
  stop(): Promise<void>;
}

/**
 * Look at a transfer's byte count every `everyMs` and report it when it moved. A look that fails (agent busy, offline) is skipped: progress
 * is a courtesy and never decides anything. The count only ever grows.
 */
export function watchTransfer(
  d: WatchDeps,
  o: { serverId: string; nsId: string; everyMs?: number; onBytes: (bytes: number) => Promise<void> | void },
): Watch {
  let stopped = false;
  let wake: (() => void) | null = null;
  let last = -1;
  const every = o.everyMs ?? 10_000;
  const sleep = () =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, every);
      t.unref?.();
      wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  const loop = (async () => {
    while (!stopped) {
      await sleep();
      if (stopped) break;
      try {
        const r = await d.agentWs.sendCommand(o.serverId, progressProbeLines(o.nsId).join("\n"), "backup", 20_000);
        const n = r.exitCode === 0 ? parseProgress(r.output) : null;
        if (n !== null && n > last && !stopped) {
          last = n;
          await o.onBytes(n);
        }
      } catch {
        /* skipped */
      }
    }
  })();
  return {
    async stop() {
      stopped = true;
      wake?.();
      await loop;
    },
  };
}
