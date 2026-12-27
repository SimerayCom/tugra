import { shq } from "../deploy/deploy-script";
import { dbContainerName, dbVolumeName, type DbEngine } from "../databases/database-script";
import { BACKUP_HELPER_IMAGE } from "../volume-backups/volume-backup-script";
import { MEMORY_HEADROOM_MIN, MEMORY_HEADROOM_SHARE, parseDockerSize } from "../coolify-inplace/inplace-memory";

/**
 * Does the server have room for a restore test? The test starts a second database next to the real one and restores the newest backup into it, so it
 * needs the disk of one more copy of the data and the memory of one more server. A server that lacks either is left alone: the test is recorded as
 * skipped. What cannot be measured is never taken as "there is room".
 */
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
/** Left free after the copy: the restore's own write-ahead log and the server's other work. */
export const DRILL_DISK_RESERVE = 2 * GIB;
/** The copy is as large as the source's data, give or take what a fresh load lays out differently. */
const DATA_MARGIN = 1.1;
/** Without a measured source, the data is judged from the compressed backup. */
const COMPRESSION_GUESS = 10;
/** These engines hold the whole dataset in memory. */
const IN_MEMORY: ReadonlySet<DbEngine> = new Set<DbEngine>(["REDIS", "KEYDB", "DRAGONFLY"]);
const MEMORY_NEED: Partial<Record<DbEngine, number>> = { MYSQL: 512 * MIB, MARIADB: 512 * MIB, MONGO: 512 * MIB, CLICKHOUSE: GIB };
const MEMORY_NEED_DEFAULT = 256 * MIB;
/** Reading the size of a very large data directory stops here; the size is then judged from the backup. */
const DU_TIMEOUT_SEC = 300;
export const ROOM_TIMEOUT_MS = (DU_TIMEOUT_SEC + 120) * 1000;

export interface DrillRoom {
  /** Free bytes on the disk Docker keeps its data on. */
  diskFree: number | null;
  memFree: number | null;
  memTotal: number | null;
  /** Bytes of the source database's data on disk. */
  dataBytes: number | null;
  /** Memory the source database's container uses now. */
  memUse: number | null;
  sourceRunning: boolean;
}

/** Read-only, on the database's host. Every reading is a marker of its own, and a missing one stays unknown. */
export function buildDrillRoomScript(db: { id: string }): string {
  const c = shq(dbContainerName(db));
  const vol = shq(dbVolumeName(db));
  const kb = `awk 'NR==1{print $1}'`;
  return [
    "set +e",
    "export LC_ALL=C",
    // the image the host-view containers run: the pinned helper when the host has it, else the agent's own; never pulled
    `HI=; if docker image inspect ${BACKUP_HELPER_IMAGE} >/dev/null 2>&1; then HI=${BACKUP_HELPER_IMAGE}; elif [ -n "$TUGRA_AGENT_IMAGE" ] && docker image inspect "$TUGRA_AGENT_IMAGE" >/dev/null 2>&1; then HI="$TUGRA_AGENT_IMAGE"; fi`,
    `DR=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null); [ -n "$DR" ] || DR=/var/lib/docker`,
    `a=; [ -n "$HI" ] && a=$(docker run --rm --pull=never --network none --mount "type=bind,src=$DR,dst=/x,readonly" --entrypoint df "$HI" -Pk /x 2>/dev/null | awk 'NR==2{print $4}')`,
    `[ -n "$a" ] || a=$(df -Pk "$DR" 2>/dev/null | awk 'NR==2{print $4}')`,
    'echo "TUGRA_ROOM_DISK ${a:--}"',
    // every writable mount of the container (its data can sit in an anonymous volume or, after a takeover, in a host folder), else the managed volume
    `M=$(docker inspect -f '{{range .Mounts}}{{if .RW}}{{if eq (index . "Type") "volume"}}{{with index . "Name"}}{{.}}{{end}}{{else}}{{.Source}}{{end}}{{"\\n"}}{{end}}{{end}}' ${c} 2>/dev/null | sed '/^$/d'); [ -n "$M" ] || M=${vol}`,
    `s=0; ok=1; while IFS= read -r m; do`,
    // a name that is not there is not mounted: docker would create it
    `  k=; case "$m" in /*) ;; *) docker volume inspect "$m" >/dev/null 2>&1 || { ok=0; continue; } ;; esac`,
    // a host folder is bound with --mount, which refuses one that is gone; -v would create it
    `  case "$m" in /*) b="type=bind,src=$m,dst=/d,readonly" ;; *) b="type=volume,src=$m,dst=/d,readonly" ;; esac`,
    `  [ -n "$HI" ] && k=$(docker run --rm --pull=never --network none --mount "$b" --entrypoint timeout "$HI" ${DU_TIMEOUT_SEC} du -sk /d 2>/dev/null </dev/null | ${kb})`,
    `  case "$k" in ''|*[!0-9]*) ok=0 ;; *) s=$((s + k)) ;; esac`,
    'done <<TUGRA_MOUNTS',
    "$M",
    "TUGRA_MOUNTS",
    `[ "$ok" = 1 ] && [ "$s" -gt 0 ] || s=-; echo "TUGRA_ROOM_DATA $s"`,
    `awk '/^MemAvailable:/{a=$2} /^MemTotal:/{t=$2} END{if(a>0&&t>0)printf "TUGRA_ROOM_MEM %.0f %.0f\\n",a,t}' /proc/meminfo 2>/dev/null`,
    `u=$(docker stats --no-stream --format '{{.MemUsage}}' ${c} 2>/dev/null | awk '{print $1}'); echo "TUGRA_ROOM_USE \${u:--}"`,
    `r=$(docker inspect -f '{{.State.Running}}' ${c} 2>/dev/null); echo "TUGRA_ROOM_SOURCE \${r:--}"`,
    "echo TUGRA_ROOM_END",
  ].join("\n");
}

export function parseDrillRoom(output: string): DrillRoom {
  const none: DrillRoom = { diskFree: null, memFree: null, memTotal: null, dataBytes: null, memUse: null, sourceRunning: false };
  if (!/^TUGRA_ROOM_END$/m.test(output)) return none;
  const kb = (re: RegExp, g = 1): number | null => {
    const m = re.exec(output);
    return m ? Number(m[g]) * 1024 : null;
  };
  const mem = /^TUGRA_ROOM_MEM (\d+) (\d+)$/m;
  const use = /^TUGRA_ROOM_USE (\S+)$/m.exec(output);
  return {
    diskFree: kb(/^TUGRA_ROOM_DISK (\d+)$/m),
    dataBytes: kb(/^TUGRA_ROOM_DATA (\d+)$/m),
    memFree: kb(mem),
    memTotal: kb(mem, 2),
    memUse: use ? parseDockerSize(use[1]) : null,
    sourceRunning: /^TUGRA_ROOM_SOURCE true$/m.test(output),
  };
}

export type RoomReason = "no_disk" | "no_memory" | "room_unknown";
export interface RoomVerdict {
  /** null = there is room. */
  reason: RoomReason | null;
  needBytes: number | null;
  freeBytes: number | null;
}

export function judgeRoom(engine: DbEngine, room: DrillRoom, backupBytes: number | null): RoomVerdict {
  const data = room.dataBytes ?? (backupBytes ? backupBytes * COMPRESSION_GUESS : null);
  if (room.diskFree === null || data === null) return { reason: "room_unknown", needBytes: null, freeBytes: room.diskFree };
  const disk = Math.ceil(data * DATA_MARGIN) + DRILL_DISK_RESERVE;
  if (room.diskFree < disk) return { reason: "no_disk", needBytes: disk, freeBytes: room.diskFree };
  if (room.memFree === null || room.memTotal === null) return { reason: "room_unknown", needBytes: null, freeBytes: null };
  const floor = MEMORY_NEED[engine] ?? MEMORY_NEED_DEFAULT;
  const copy = IN_MEMORY.has(engine) ? Math.max(floor, Math.ceil(room.memUse !== null ? room.memUse * 1.2 : data * 3)) : floor;
  const memory = copy + Math.max(MEMORY_HEADROOM_MIN, Math.round(room.memTotal * MEMORY_HEADROOM_SHARE));
  if (room.memFree < memory) return { reason: "no_memory", needBytes: memory, freeBytes: room.memFree };
  return { reason: null, needBytes: null, freeBytes: null };
}
