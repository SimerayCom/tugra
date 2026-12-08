/**
 * Real-bash run of the build guard lines against a stub `docker`: the cap flag is set only when the host answered "ok", a short disk is
 * cleaned and re-checked (and stops the deploy only when it stays short), every other answer leaves the build exactly as before.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILD_SLICE, buildCgroupName, buildFailedTail, buildGuardHostScript, buildGuardSteps, buildMeasureSteps, buildMemoryHostScript, buildPeakHostScript, parseBuildPeak, parseFailureReason, parseImageBytes, withFailureNote } from "./build-cap";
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

  describe("a build that ran out of memory says so", () => {
    const memLine = (kill: number, oom: number) => `TUGRA_BUILD_MEM oom_kill=${kill} oom=${oom} max=${2 * GIB} peak=${2 * GIB - 4096}`;
    /** The guard, then a build that fails with `code` (the stub `false`/exit), with the same tail the deploy script puts after docker build. */
    const failing = (drun: string, code = 137, cleanup = "") =>
      run({ DRUNS: `${ok(50 * GIB)};${drun}` }, 5 * GIB, [`( exit ${code} )${buildFailedTail(cleanup)}`]);

    it("names the limit and the peak, prints the machine-readable reason and keeps the build's exit code", () => {
      const r = failing(memLine(3, 1));
      expect(r.code).toBe(137);
      expect(r.out).toContain("TUGRA: the build ran out of memory (limit 2048 MiB, peak 2047 MiB); move the build to a build server or free memory");
      expect(parseFailureReason(r.out)).toBe("build_oom");
    });

    it("counts the `oom` counter alone (an allocation that failed under the cap) as out of memory", () => {
      const r = failing(memLine(0, 2));
      expect(r.code).toBe(137);
      expect(parseFailureReason(r.out)).toBe("build_oom");
    });

    it("says nothing about memory when the counters are zero, and still fails with the build's own code", () => {
      const r = failing(memLine(0, 0), 2);
      expect(r.code).toBe(2);
      expect(r.out).not.toContain("ran out of memory");
      expect(parseFailureReason(r.out)).toBeNull();
    });

    it("is fail-open: no cap on this box, or a helper that cannot read, leaves the failure exactly as it was", () => {
      const noCap = run({ DRUNS: `TUGRA_DISK avail=${50 * GIB} TUGRA_BUILDCAP skip=docker-cgroups` }, 5 * GIB, [`( exit 137 )${buildFailedTail()}`]);
      expect(noCap.code).toBe(137);
      expect(noCap.out).not.toContain("ran out of memory");
      const blind = failing("TUGRA_HOST_UNAVAILABLE reason=not-host-pid");
      expect(blind.code).toBe(137);
      expect(blind.out).not.toContain("ran out of memory");
      expect(parseFailureReason(blind.out)).toBeNull();
    });

    it("leaves out the numbers it could not read", () => {
      const r = failing("TUGRA_BUILD_MEM oom_kill=1 oom=0 max= peak=");
      expect(r.out).toContain("TUGRA: the build ran out of memory; move the build to a build server or free memory");
    });

    it("runs the build's own cleanup after the check and before it exits", () => {
      const r = failing(memLine(1, 0), 137, 'echo "CLEANED"');
      expect(r.code).toBe(137);
      expect(r.out.indexOf("ran out of memory")).toBeLessThan(r.out.indexOf("CLEANED"));
    });

    it("the success path prints nothing of it", () => {
      const r = run({ DRUNS: ok(50 * GIB) }, 5 * GIB, [`true${buildFailedTail()}`]);
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("ran out of memory");
    });

    describe("the host script, on a cgroup directory it can read", () => {
      let root: string;
      const cg = "bcmx1abc";
      beforeEach(() => {
        root = mkdtempSync(join(dir, "cg-"));
        mkdirSync(join(root, BUILD_SLICE, cg), { recursive: true });
        writeFileSync(join(root, BUILD_SLICE, "memory.max"), "2147483648\n");
        writeFileSync(join(root, BUILD_SLICE, cg, "memory.peak"), "2000000000\n");
      });
      const events = (kill: number, oom: number) => `low 0\nhigh 0\nmax 12\noom ${oom}\noom_kill ${kill}\noom_group_kill 0\n`;
      const hostRun = () => spawnSync("bash", ["-c", buildMemoryHostScript(cg, root)], { encoding: "utf8" }).stdout.trim();

      it("reads oom_kill>0 from memory.events, the cap and the peak", () => {
        writeFileSync(join(root, BUILD_SLICE, cg, "memory.events"), events(2, 1));
        expect(hostRun()).toBe("TUGRA_BUILD_MEM oom_kill=2 oom=1 max=2147483648 peak=2000000000");
      });

      it("reads oom_kill=0", () => {
        writeFileSync(join(root, BUILD_SLICE, cg, "memory.events"), events(0, 0));
        expect(hostRun()).toBe("TUGRA_BUILD_MEM oom_kill=0 oom=0 max=2147483648 peak=2000000000");
      });

      it("answers zeros and empty numbers when the files are not there, and an unlimited cap (`max`) as no number", () => {
        rmSync(join(root, BUILD_SLICE, cg), { recursive: true, force: true });
        writeFileSync(join(root, BUILD_SLICE, "memory.max"), "max\n");
        expect(hostRun()).toBe("TUGRA_BUILD_MEM oom_kill=0 oom=0 max= peak=");
      });

      it("is valid sh and takes only a plain cgroup name", () => {
        expect(spawnSync("sh", ["-n", "-c", buildMemoryHostScript(cg)]).status).toBe(0);
        expect(() => buildMemoryHostScript("../x")).toThrow();
        expect(() => buildMemoryHostScript(cg, "/x y")).toThrow();
      });
    });

    it("parses only a known reason, the last one, on its own line", () => {
      expect(parseFailureReason("noise\nTUGRA_FAILURE=build_oom\n")).toBe("build_oom");
      expect(parseFailureReason("TUGRA_FAILURE=nope\n")).toBeNull();
      expect(parseFailureReason("x TUGRA_FAILURE=build_oom")).toBeNull();
      expect(parseFailureReason("")).toBeNull();
    });

    it("adds the plain line to a stored log that lost the host's one (a long build keeps only its head), never twice", () => {
      const cut = withFailureNote("head of a long build", "build_oom");
      expect(cut).toContain("the build ran out of memory; move the build to a build server or free memory");
      expect(parseFailureReason(cut)).toBe("build_oom");
      const full = "x\nTUGRA: the build ran out of memory (limit 1 MiB, peak 1 MiB); move the build to a build server or free memory\nTUGRA_FAILURE=build_oom";
      expect(withFailureNote(full, "build_oom")).toBe(full);
      expect(withFailureNote("plain", null)).toBe("plain");
    });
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
    // a failed build runs the out-of-memory check, then leaves with the build's own exit code
    expect(df).toMatch(/docker build \$TUGRA_CGP.* \|\| \{ rc=\$\?; tugra_build_failed; exit \$rc; \}/);
    expect(st).toMatch(/docker build \$TUGRA_CGP.* \|\| \{ rc=\$\?; tugra_build_failed; exit \$rc; \}/);
    expect(df.indexOf("tugra_build_failed() {")).toBeLessThan(df.indexOf("docker build $TUGRA_CGP"));
    const inline = buildRunScript({ ...base, buildType: "DOCKERFILE", inlineDockerfile: "FROM scratch" } as AppSpec, "v1");
    expect(inline).toMatch(/\|\| \{ rc=\$\?; tugra_build_failed; rm -f [^;]+; exit \$rc; \}/);
    expect(spawnSync("bash", ["-n", "-c", inline]).status).toBe(0);
    expect(spawnSync("bash", ["-n", "-c", st]).status).toBe(0);
  });
});
