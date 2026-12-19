import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMemoryReadScript, copyFits, parseDockerSize, parseMemoryRead } from "./inplace-memory";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

describe("in-place memory check: the script on a real sh", () => {
  const run = (meminfo: string | null, stats: string, id = "abc123"): string => {
    const dir = mkdtempSync(join(tmpdir(), "ip-mem-"));
    const mi = join(dir, "meminfo");
    if (meminfo !== null) writeFileSync(mi, meminfo);
    // a docker that answers `stats` for the one container asked about, and logs its arguments
    writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$@" >> "${dir}/args"\n[ "$1" = stats ] && [ "$5" = "${id}" ] && printf '%s\\n' ${JSON.stringify(stats)}\nexit 0\n`);
    chmodSync(join(dir, "docker"), 0o755);
    return execFileSync("sh", ["-c", buildMemoryReadScript(id.split(","), mi)], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: "utf8" });
  };

  it("reads MemAvailable, MemTotal and the container's use", () => {
    const out = run("MemTotal:        4000000 kB\nMemFree:          100000 kB\nMemAvailable:    1000000 kB\n", "312.5MiB / 3.8GiB");
    expect(parseMemoryRead(out)).toEqual({ avail: 1000000 * 1024, total: 4000000 * 1024, use: Math.round(312.5 * MiB) });
  });

  it("a container docker cannot read leaves the use unknown; a box without meminfo is unreadable", () => {
    expect(parseMemoryRead(run("MemTotal: 4000000 kB\nMemAvailable: 1000000 kB\n", ""))?.use).toBeNull();
    expect(parseMemoryRead(run(null, "10MiB / 1GiB"))).toBeNull();
  });

  it("sums the use of every container of a service; one that cannot be read makes the use unknown", () => {
    const mi = "MemTotal: 4000000 kB\nMemAvailable: 1000000 kB\n";
    const dir = mkdtempSync(join(tmpdir(), "ip-mem-"));
    writeFileSync(join(dir, "meminfo"), mi);
    writeFileSync(join(dir, "docker"), `#!/bin/sh\ncase "$5" in a) echo "100MiB / 4GiB";; b) echo "1.5GiB / 4GiB";; esac\nexit 0\n`);
    chmodSync(join(dir, "docker"), 0o755);
    const sh = (ids: string[]) => execFileSync("sh", ["-c", buildMemoryReadScript(ids, join(dir, "meminfo"))], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: "utf8" });
    expect(parseMemoryRead(sh(["a", "b"]))?.use).toBe(100 * MiB + 1.5 * GiB);
    expect(parseMemoryRead(sh(["a", "gone"]))?.use).toBeNull();
  });

  it("passes the container id quoted, whatever it holds", () => {
    const out = run("MemTotal: 4000000 kB\nMemAvailable: 1000000 kB\n", "1GiB / 4GiB", "x'; touch /tmp/no; '");
    expect(parseMemoryRead(out)?.use).toBe(GiB);
  });
});

describe("in-place memory check: sizes and the verdict", () => {
  it("parses docker's sizes, binary and decimal", () => {
    expect(parseDockerSize("0B")).toBe(0);
    expect(parseDockerSize("1.5KiB")).toBe(1536);
    expect(parseDockerSize("2GiB")).toBe(2 * GiB);
    expect(parseDockerSize("3MB")).toBe(3e6);
    expect(parseDockerSize("--")).toBeNull();
    expect(parseDockerSize("")).toBeNull();
  });

  it("starts the copy beside Coolify's only when the box keeps its headroom (256 MiB, or 5% of a large box)", () => {
    expect(copyFits({ avail: 2 * GiB, total: 4 * GiB, use: 512 * MiB })).toBe(true);
    expect(copyFits({ avail: 700 * MiB, total: 4 * GiB, use: 500 * MiB })).toBe(false);
    expect(copyFits({ avail: 756 * MiB, total: 4 * GiB, use: 500 * MiB })).toBe(true);
    // a 64 GiB box keeps 3.2 GiB free
    expect(copyFits({ avail: 5 * GiB, total: 64 * GiB, use: 2 * GiB })).toBe(false);
  });

  it("cannot tell when the box or the container could not be read", () => {
    expect(copyFits(null)).toBeNull();
    expect(copyFits({ avail: GiB, total: 4 * GiB, use: null })).toBeNull();
  });
});
