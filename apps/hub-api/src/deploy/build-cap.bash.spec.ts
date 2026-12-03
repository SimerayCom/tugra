/**
 * Real-bash run of the build guard lines against a stub `docker`: the cap flag is set only when the host answered "ok", a short disk is
 * cleaned and re-checked (and stops the deploy only when it stays short), every other answer leaves the build exactly as before.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILD_SLICE, buildCgroupName, buildGuardHostScript, buildGuardSteps, buildMeasureSteps, buildPeakHostScript, parseBuildPeak, parseImageBytes } from "./build-cap";
import { buildRunScript, type AppSpec } from "./deploy-script";

const bashAvailable = spawnSync("bash", ["-c", "echo ok"]).stdout?.toString().trim() === "ok";
const d = bashAvailable ? describe : describe.skip;
const GIB = 1024 ** 3;

d("build guard (real bash + stub docker)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-bc-"));
    // `docker run` (the host helper) answers the next line of $DRUNS (one per call, `;`-separated); prune calls are logged.
    writeFileSync(
      join(dir, "docker"),
      [
        "#!/bin/bash",
        'if [ "$1" = run ]; then n=$(cat "$CNT" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$CNT"; echo "$DRUNS" | tr ";" "\\n" | sed -n "${n}p"; exit 0; fi',
        'if [ "$1" = builder ] || [ "$1" = image ] && [ "$2" = prune ]; then echo "$*" >> "$LOG"; exit 0; fi',
        'if [ "$1" = builder ]; then echo "$*" >> "$LOG"; exit 0; fi',
        'if [ "$1" = image ] && [ "$2" = inspect ]; then echo "${IMGSIZE:-}"; exit 0; fi',
        "exit 0",
      ].join("\n"),
    );
    chmodSync(join(dir, "docker"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (env: Record<string, string>, need = 5 * GIB, after: string[] = []) => {
    const cnt = join(dir, `cnt-${Math.random()}`);
    const log = join(dir, `log-${Math.random()}`);
    writeFileSync(log, "");
    const script = ["set -e", ...buildGuardSteps("cmx1abc", need), 'echo "CGP=[$TUGRA_CGP]"', ...after].join("\n");
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${dir}:${process.env.PATH}`, TUGRA_AGENT_IMAGE: "agent:1", CNT: cnt, LOG: log, ...env }, encoding: "utf8" });
    return { code: r.status, out: r.stdout + r.stderr, log: readFileSync(log, "utf8") };
  };
  const ok = (disk: number) => `TUGRA_DISK avail=${disk} TUGRA_BUILDCAP ok max=${2 * GIB}`;

  it("caps the build in its own cgroup and logs the cap when the host set it", () => {
    const r = run({ DRUNS: ok(50 * GIB) });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`CGP=[--cgroup-parent=${BUILD_SLICE}/bcmx1abc ]`);
    expect(r.out).toContain("TUGRA: build memory capped at 2048 MiB, low CPU and disk priority");
    expect(r.log).toBe(""); // enough disk: nothing pruned
  });

  it("cleans the build cache and untagged images when the disk is short, then builds", () => {
    const r = run({ DRUNS: `${ok(2 * GIB)};${ok(9 * GIB)}` });
    expect(r.code).toBe(0);
    expect(r.out).toContain("TUGRA: low disk: 2.0 GB free, the build needs ~5.0 GB");
    expect(r.out).toContain("TUGRA: 9.0 GB free after cleanup");
    expect(r.log).toContain("builder prune -af");
    expect(r.log).toContain("image prune -f");
    expect(r.log).not.toMatch(/volume|container|system/);
  });

  it("stops before the build with the numbers when the disk stays short", () => {
    const r = run({ DRUNS: `${ok(2 * GIB)};${ok(3 * GIB)}` });
    expect(r.code).toBe(1);
    expect(r.out).toContain("TUGRA: not enough disk space to build: needs ~5.0 GB, 3.0 GB free after cleanup");
    expect(r.out).not.toContain("CGP=");
  });

  it("builds as before and says why when the host could not cap", () => {
    const r = run({ DRUNS: `TUGRA_DISK avail=${50 * GIB} TUGRA_BUILDCAP skip=docker-cgroups` });
    expect(r.code).toBe(0);
    expect(r.out).toContain("CGP=[]");
    expect(r.out).toContain("TUGRA: build limits not applied (TUGRA_BUILDCAP skip=docker-cgroups)");
  });

  it("builds as before when the helper cannot enter the host (no disk reading: never stops the build)", () => {
    const r = run({ DRUNS: "TUGRA_HOST_UNAVAILABLE reason=not-host-pid" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("CGP=[]");
    expect(r.out).toContain("reason=not-host-pid");
  });

  it("prints the build's peak memory and the image size after the build", () => {
    const r = run({ DRUNS: `${ok(50 * GIB)};TUGRA_PEAK 2147483648`, IMGSIZE: "734003200" }, 5 * GIB, buildMeasureSteps("cmx1abc", "tugra_a:v1"));
    expect(r.code).toBe(0);
    expect(parseBuildPeak(r.out)).toBe(2147483648);
    expect(parseImageBytes(r.out)).toBe(734003200);
  });

  it("reads only the LAST marker (a build cannot pre-empt the real one) and ignores garbage", () => {
    expect(parseBuildPeak("TUGRA_BUILD_PEAK=1\nnoise\nTUGRA_BUILD_PEAK=900\n")).toBe(900);
    expect(parseBuildPeak("TUGRA_BUILD_PEAK=abc\n")).toBeNull();
    expect(parseImageBytes("")).toBeNull();
  });

  it("the host scripts are valid sh and never cap below the floor", () => {
    expect(spawnSync("sh", ["-n", "-c", buildGuardHostScript()]).status).toBe(0);
    expect(spawnSync("sh", ["-n", "-c", buildPeakHostScript("bcmx1abc")]).status).toBe(0);
    expect(buildGuardHostScript()).toContain(`systemctl set-property --runtime ${BUILD_SLICE} MemoryMax=$max MemorySwapMax=0`);
    expect(buildGuardHostScript()).toMatch(/max=\$\(\(768 \* 1048576\)\)/);
    expect(() => buildPeakHostScript("../x")).toThrow();
    expect(buildCgroupName("carry-CMX1.ab")).toBe("bcarrycmx1ab");
  });

  it("a Dockerfile build and a static build pass the flag to docker build and measure after it", () => {
    const base = { id: "app1", name: "web", image: null, port: 3000, env: {}, domain: null, source: "GIT", gitUrl: "https://g/x.git", gitBranch: "main" } as unknown as AppSpec;
    const df = buildRunScript({ ...base, buildType: "DOCKERFILE", buildDiskNeedBytes: 7 * GIB } as AppSpec, "v1");
    expect(df).toMatch(/docker build \$TUGRA_CGP/);
    expect(df.indexOf('TUGRA_CGP=""')).toBeLessThan(df.indexOf("docker build $TUGRA_CGP"));
    expect(df.indexOf("TUGRA_IMAGE_BYTES")).toBeGreaterThan(df.indexOf("docker build $TUGRA_CGP"));
    expect(df).toContain(`-lt ${7 * GIB} ]`);
    const st = buildRunScript({ ...base, buildType: "STATIC", buildCommand: "npm run build", outputDir: "dist" } as AppSpec, "v1");
    expect(st).toMatch(/docker build \$TUGRA_CGP/);
    expect(spawnSync("bash", ["-n", "-c", df]).status).toBe(0);
  });
});
