import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMemoryReadScript, copyFits, parseDockerSize, parseMemoryRead } from "./inplace-memory";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

describe("in-place memory check: the script on a real sh", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const MI = "MemTotal:        4000000 kB\nMemFree:          100000 kB\nMemAvailable:    1000000 kB\n";
  /** A docker whose one `stats` call answers for the containers in `uses` (short id + use, as `--format '{{.ID}} {{.MemUsage}}'` prints). */
  const run = (meminfo: string | null, uses: Record<string, string>, ids: string[]): { out: string; args: string } => {
    const dir = mkdtempSync(join(tmpdir(), "ip-mem-"));
    const mi = join(dir, "meminfo");
    if (meminfo !== null) writeFileSync(mi, meminfo);
    const table = Object.entries(uses).map(([id, u]) => `${id} ${u}`).join("\n");
    writeFileSync(join(dir, "table"), table);
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh\nfor a in "$@"; do echo "[$a]" >> "${dir}/args"; done\n[ "$1" = stats ] || exit 9\nshift 4\nfor id in "$@"; do grep "^$id " "${dir}/table" | while read -r full u; do echo "$(printf %s "$full" | cut -c1-12) $u / 3.8GiB"; done; done\nexit 0\n`,
    );
    chmodSync(join(dir, "docker"), 0o755);
    const out = execFileSync("sh", ["-c", buildMemoryReadScript(ids, mi)], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: "utf8" });
    let args = "";
    try {
      args = execFileSync("cat", [join(dir, "args")], { encoding: "utf8" });
    } catch {
      args = "";
    }
    return { out, args };
  };

  it("reads MemAvailable, MemTotal and the container's use", () => {
    const { out } = run(MI, { [A]: "312.5MiB" }, [A]);
    expect(parseMemoryRead(out, [A])).toEqual({ avail: 1000000 * 1024, total: 4000000 * 1024, use: Math.round(312.5 * MiB) });
  });

  it("asks docker once for every container of a service and sums them; one that does not answer makes the use unknown", () => {
    const { out, args } = run(MI, { [A]: "100MiB", [B]: "1.5GiB" }, [A, B]);
    expect(args.match(/\[stats\]/g)).toHaveLength(1);
    expect(parseMemoryRead(out, [A, B])?.use).toBe(100 * MiB + 1.5 * GiB);
    expect(parseMemoryRead(run(MI, { [A]: "100MiB" }, [A, B]).out, [A, B])?.use).toBeNull();
  });

  it("a box without meminfo is unreadable", () => {
    expect(parseMemoryRead(run(null, { [A]: "10MiB" }, [A]).out, [A])).toBeNull();
  });

  it("passes each container id quoted, whatever it holds", () => {
    const odd = "x'; touch /tmp/no; '";
    const { args } = run(MI, {}, [odd]);
    expect(args).toContain(`[${odd}]`);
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
