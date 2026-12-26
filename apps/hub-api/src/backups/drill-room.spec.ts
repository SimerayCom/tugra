import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDrillRoomScript, DRILL_DISK_RESERVE, judgeRoom, parseDrillRoom, type DrillRoom } from "./drill-room";

const GIB = 1024 ** 3;
const room = (o: Partial<DrillRoom> = {}): DrillRoom => ({ diskFree: 100 * GIB, memFree: 8 * GIB, memTotal: 16 * GIB, dataBytes: 5 * GIB, memUse: GIB, sourceRunning: true, ...o });

describe("is there room for a restore test", () => {
  it("needs one more copy of the data on the disk, with a reserve", () => {
    expect(judgeRoom("POSTGRES", room(), null).reason).toBeNull();
    const v = judgeRoom("POSTGRES", room({ diskFree: 5 * GIB + DRILL_DISK_RESERVE }), null);
    expect(v).toMatchObject({ reason: "no_disk", freeBytes: 5 * GIB + DRILL_DISK_RESERVE });
    expect(v.needBytes).toBeGreaterThan(v.freeBytes!);
  });
  it("what could not be read is never taken as room", () => {
    expect(judgeRoom("POSTGRES", room({ diskFree: null }), 1).reason).toBe("room_unknown");
    expect(judgeRoom("POSTGRES", room({ dataBytes: null }), null).reason).toBe("room_unknown");
    expect(judgeRoom("POSTGRES", room({ memFree: null }), 1).reason).toBe("room_unknown");
  });
  it("a database whose size could not be measured is judged from its compressed backup", () => {
    expect(judgeRoom("POSTGRES", room({ dataBytes: null, diskFree: 20 * GIB }), GIB).reason).toBeNull();
    expect(judgeRoom("POSTGRES", room({ dataBytes: null, diskFree: 20 * GIB }), 3 * GIB).reason).toBe("no_disk");
  });
  it("an in-memory engine needs its whole dataset in memory a second time", () => {
    const tight = room({ memFree: 3 * GIB, memUse: 2.5 * GIB });
    expect(judgeRoom("REDIS", tight, null).reason).toBe("no_memory");
    expect(judgeRoom("POSTGRES", tight, null).reason).toBeNull();
  });
});

describe("the reading itself (the script, run by a real shell)", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "drill-room-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (o: { mounts?: string; volumes?: string[]; du?: string; image?: boolean; running?: string }) => {
    const docker = [
      "#!/bin/bash",
      `echo "$*" >> ${dir}/calls`,
      'case "$1 $2" in',
      '"info --format") echo /var/lib/docker;;',
      `"image inspect") ${o.image === false ? "exit 1" : "exit 0"};;`,
      `"inspect -f") case "$3" in *State*) echo ${o.running ?? "true"}; exit 0;; esac; printf '%b' '${o.mounts ?? "tugra_db_x1_data\\n\\n"}';;`,
      `"volume inspect") case " ${(o.volumes ?? ["tugra_db_x1_data"]).join(" ")} " in *" $3 "*) exit 0;; *) exit 1;; esac;;`,
      `"run --rm") case "$*" in *"--entrypoint df"*) printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/sda 9 9 5000000 9%% /x\\n';; *) ${o.du ?? "printf '2000\\t/d\\n'"};; esac;;`,
      '"stats --no-stream") echo "64MiB / 2GiB";;',
      "esac",
    ].join("\n");
    writeFileSync(join(dir, "docker"), docker);
    chmodSync(join(dir, "docker"), 0o755);
    const r = spawnSync("bash", ["-c", buildDrillRoomScript({ id: "x1" })], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    return { ...r, room: parseDrillRoom(r.stdout) };
  };

  it("reads the free disk, the data and the memory", () => {
    const r = run({});
    expect(r.room).toMatchObject({ diskFree: 5000000 * 1024, dataBytes: 2000 * 1024, memUse: 64 * 1024 ** 2 });
  });
  it("adds every writable mount, a host folder included", () => {
    expect(run({ mounts: "tugra_db_x1_data\\n\\n/data/pg\\n\\n" }).room.dataBytes).toBe(4000 * 1024);
  });
  it("a size it could not read leaves the whole size unknown, and a missing volume is not created", () => {
    expect(run({ du: "exit 1" }).room.dataBytes).toBeNull();
    rmSync(join(dir, "calls"));
    const r = run({ volumes: [] });
    expect(r.room.dataBytes).toBeNull();
    const calls = spawnSync("cat", [join(dir, "calls")], { encoding: "utf8" }).stdout;
    expect(calls).not.toMatch(/src=tugra_db_x1_data/);
  });
  it("binds a host folder so that one that is gone is refused, never created", () => {
    run({ mounts: "/data/pg\\n\\n" });
    const calls = spawnSync("cat", [join(dir, "calls")], { encoding: "utf8" }).stdout;
    expect(calls).toContain("--mount type=bind,src=/data/pg,dst=/d,readonly");
    expect(calls).not.toContain("-v /data/pg");
  });
  it("tells whether the live database runs, and takes no answer as no", () => {
    expect(run({}).room.sourceRunning).toBe(true);
    expect(run({ running: "false" }).room.sourceRunning).toBe(false);
    expect(run({ running: "" }).room.sourceRunning).toBe(false);
  });
  it("output that was cut before its end says nothing", () => {
    expect(parseDrillRoom("TUGRA_ROOM_DISK 5000000\n")).toEqual({ diskFree: null, dataBytes: null, memFree: null, memTotal: null, memUse: null, sourceRunning: false });
  });
});
