import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Test helper: scripts/update.sh refuses to run an update without the host stack lock, which is flock(1). Machines that ship none
 * (macOS) get this python stand-in in the rig's bin dir; it behaves like `flock [-s] -n <fd>` (0 = locked, 1 = held by someone else; -s shared).
 */
export function installFlockStandIn(bin: string): void {
  if (spawnSync("sh", ["-c", "command -v flock"]).status === 0) return;
  writeFileSync(
    join(bin, "flock"),
    "#!/usr/bin/env python3\nimport fcntl, sys\na = sys.argv[1:]\nnb = False\nsh = False\nwhile a and a[0].startswith('-'):\n    nb = nb or a[0] == '-n'\n    sh = sh or a[0] == '-s'\n    a = a[1:]\ntry:\n    fcntl.flock(int(a[0]), (fcntl.LOCK_SH if sh else fcntl.LOCK_EX) | (fcntl.LOCK_NB if nb else 0))\nexcept BlockingIOError:\n    sys.exit(1)\n",
    { mode: 0o755 },
  );
}
