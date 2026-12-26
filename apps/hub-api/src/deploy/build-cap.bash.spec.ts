/**
 * Real-bash run of the build guard lines against a stub `docker`: the cap flag is set only when the host answered "ok", a short disk is
 * cleaned and re-checked (and stops the deploy only when it stays short), every other answer leaves the build exactly as before.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILD_SLICE, buildCgroupName, stableCgroupName, buildFailedTail, buildGuardHostScript, buildGuardSteps, buildMeasureSteps, buildMemoryHostScript, buildPeakHostScript, parseBuildPeak, parseFailureEvidence, parseFailureInfo, parseFailureReason, parseImageBytes, parseImageMeasure, withFailureNote } from "./build-cap";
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
        'if [ "$1" = history ]; then [ -n "$LAYERS" ] || exit 1; echo "$LAYERS" | tr " " "\\n"; exit 0; fi',
        'if [ "$1" = info ]; then [ -n "$ENGINE" ] || exit 1; echo "$ENGINE"; exit 0; fi',
        "exit 0",
      ].join("\n"),
    );
    chmodSync(join(dir, "docker"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const NONCE = "0123456789abcdef0123456789abcdef";
  const run = (env: Record<string, string>, need = 5 * GIB, after: string[] = [], nonce?: string) => {
    const cnt = join(dir, `cnt-${Math.random()}`);
    const log = join(dir, `log-${Math.random()}`);
    writeFileSync(log, "");
    const script = ["set -e", ...buildGuardSteps("cmx1abc", need, nonce), 'echo "CGP=[$TUGRA_CGP]"', ...after].join("\n");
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
    const r = run({ DRUNS: `${ok(50 * GIB)};TUGRA_PEAK 2147483648`, LAYERS: "700000000 0 34003200" }, 5 * GIB, buildMeasureSteps("tugra_a:v1"));
    expect(r.code).toBe(0);
    expect(parseBuildPeak(r.out)).toBe(2147483648);
    expect(parseImageBytes(r.out)).toBe(734003200);
  });

  it("the same image has the same size in both image stores, though docker's own .Size differs", () => {
    const measure = (env: Record<string, string>) => {
      const r = run({ DRUNS: ok(50 * GIB), ...env }, 5 * GIB, buildMeasureSteps("tugra_a:v1"));
      expect(r.code).toBe(0);
      return parseImageMeasure(r.out);
    };
    const layers = { LAYERS: "1000000000 0 116000000" };
    expect(measure({ ...layers, IMGSIZE: "1116000000", ENGINE: '28.5.2 [["Backing Filesystem","extfs"]]' })).toEqual({ imageBytes: 1116000000, imageContentBytes: null, imageEngine: "28.5.2/classic" });
    expect(measure({ ...layers, IMGSIZE: "216000000", ENGINE: '29.1.3 [["driver-type","io.containerd.snapshotter.v1"]]' })).toEqual({ imageBytes: 1116000000, imageContentBytes: 216000000, imageEngine: "29.1.3/containerd" });
    // a "packed" size that is not smaller is not one
    expect(measure({ ...layers, IMGSIZE: "1332000000", ENGINE: '29.1.3 [["driver-type","io.containerd.snapshotter.v1"]]' }).imageContentBytes).toBeNull();
    // docker does not answer: nothing is measured and the deploy goes on
    expect(measure({})).toEqual({ imageBytes: null, imageContentBytes: null, imageEngine: null });
  });

  it("says the build is over, with the deploy's nonce, once the image is built (and not without a nonce)", () => {
    const NONCE = "0123456789abcdef0123456789abcdef";
    const r = run({ DRUNS: `${ok(50 * GIB)};TUGRA_PEAK 2147483648`, IMGSIZE: "734003200" }, 5 * GIB, buildMeasureSteps("tugra_a:v1", NONCE));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`TUGRA_BUILD_DONE=${NONCE}`);
    expect(buildMeasureSteps("tugra_a:v1").join("\n")).not.toContain("TUGRA_BUILD_DONE");
    expect(buildMeasureSteps("tugra_a:v1", "not-a-nonce").join("\n")).not.toContain("TUGRA_BUILD_DONE");
  });

  it("reads only the LAST marker (a build cannot pre-empt the real one) and ignores garbage", () => {
    expect(parseBuildPeak("TUGRA_BUILD_PEAK=1\nnoise\nTUGRA_BUILD_PEAK=900\n")).toBe(900);
    expect(parseBuildPeak("TUGRA_BUILD_PEAK=abc\n")).toBeNull();
    expect(parseImageBytes("")).toBeNull();
  });

  describe("a build that ran out of memory says so", () => {
    const memLine = (kill: number, oom: number) => `TUGRA_BUILD_MEM oom_kill=${kill} oom=${oom} max=${2 * GIB} peak=${2 * GIB - 4096}`;
    /** The guard (with the deploy's nonce), then a build that fails with `code`, with the same tail the deploy script puts after docker build. */
    const failing = (drun: string, code = 137, cleanup = "", env: Record<string, string> = {}, buildOutput = "") =>
      run({ DRUNS: `${ok(50 * GIB)};${drun}`, ...env }, 5 * GIB, [`( ${buildOutput ? `printf '%b\\n' ${JSON.stringify(buildOutput)}; ` : ""}exit ${code} )${buildFailedTail(cleanup)}`], NONCE);

    it("names this build's peak and the SHARED limit, prints the nonce-carrying reason and keeps the build's exit code, when the build's own exit status is the kill (137)", () => {
      const r = failing(memLine(3, 1), 137);
      expect(r.code).toBe(137);
      expect(r.out).toContain("TUGRA: the build ran out of memory (peak 2047 MiB, shared build limit 2048 MiB); move the build to a build server or free memory");
      expect(r.out).toContain(`TUGRA_FAILURE=build_oom:${NONCE}`);
      expect(parseFailureReason(r.out, NONCE)).toBe("build_oom");
    });

    it("does not claim a kill for the `oom` counter alone: it says the limit was hit and records no reason", () => {
      const r = failing(memLine(0, 2));
      expect(r.code).toBe(137);
      expect(r.out).toContain("TUGRA: the build hit its memory limit (peak 2047 MiB, shared build limit 2048 MiB); move the build to a build server or free memory");
      expect(r.out).not.toContain("ran out of memory");
      expect(r.out).not.toContain("TUGRA_FAILURE");
      expect(parseFailureReason(r.out, NONCE)).toBeNull();
    });

    it("a kill during a build that then fails with another exit status is EVIDENCE only: the log says a process was killed, no failure cause is recorded", () => {
      const r = failing(memLine(2, 1), 1);
      expect(r.code).toBe(1);
      expect(r.out).toContain("TUGRA: a process was killed for memory during the build (peak 2047 MiB, shared build limit 2048 MiB); the build itself failed with exit status 1, so the kill may not be why");
      expect(r.out).not.toContain("ran out of memory");
      expect(r.out).toContain(`TUGRA_EVIDENCE=oom_kill:${NONCE}`);
      expect(r.out).not.toContain("TUGRA_FAILURE");
      expect(parseFailureReason(r.out, NONCE)).toBeNull();
      expect(parseFailureEvidence(r.out, NONCE)).toBe("oom_kill");
      expect(parseFailureInfo(r.out, NONCE)).toEqual({ reason: null, evidence: "oom_kill" });
    });

    it("an exit status of 137 with no kill recorded in the build's cgroup is not called out of memory either", () => {
      const r = failing(memLine(0, 0), 137);
      expect(r.code).toBe(137);
      expect(r.out).not.toContain("ran out of memory");
      expect(parseFailureInfo(r.out, NONCE)).toEqual({ reason: null, evidence: null });
    });

    it("says nothing about memory when the counters are zero, and still fails with the build's own code", () => {
      const r = failing(memLine(0, 0), 2);
      expect(r.code).toBe(2);
      expect(r.out).not.toContain("memory limit");
      expect(r.out).not.toContain("ran out of memory");
      expect(parseFailureReason(r.out, NONCE)).toBeNull();
    });

    it("is fail-open: no cap on this box, or a helper that cannot read, leaves the failure exactly as it was", () => {
      const noCap = run({ DRUNS: `TUGRA_DISK avail=${50 * GIB} TUGRA_BUILDCAP skip=docker-cgroups` }, 5 * GIB, [`( exit 137 )${buildFailedTail()}`], NONCE);
      expect(noCap.code).toBe(137);
      expect(noCap.out).not.toContain("ran out of memory");
      const blind = failing("TUGRA_HOST_UNAVAILABLE reason=not-host-pid");
      expect(blind.code).toBe(137);
      expect(blind.out).not.toContain("ran out of memory");
      expect(parseFailureReason(blind.out, NONCE)).toBeNull();
    });

    it("leaves out the numbers it could not read", () => {
      const r = failing("TUGRA_BUILD_MEM oom_kill=1 oom=0 max= peak=");
      expect(r.out).toContain("TUGRA: the build ran out of memory; move the build to a build server or free memory");
    });

    it("runs the build's own cleanup BEFORE the check, so a stalled helper never delays it", () => {
      const r = failing(memLine(1, 0), 137, 'echo "CLEANED"');
      expect(r.code).toBe(137);
      expect(r.out.indexOf("CLEANED")).toBeGreaterThan(-1);
      expect(r.out.indexOf("CLEANED")).toBeLessThan(r.out.indexOf("ran out of memory"));
    });

    it("keeps the build's exit code when the cleanup fails (a failing `rm` under set -e)", () => {
      const rmDir = mkdtempSync(join(dir, "rm-"));
      writeFileSync(join(rmDir, "rm"), '#!/bin/bash\necho "RM-FAILED"; exit 1\n');
      chmodSync(join(rmDir, "rm"), 0o755);
      const r = failing(memLine(1, 0), 137, "rm -f /tmp/x.Dockerfile", { PATH: `${rmDir}:${dir}:${process.env.PATH}` });
      expect(r.code).toBe(137);
      expect(r.out).toContain("RM-FAILED");
      expect(r.out).toContain("ran out of memory"); // the diagnostic still ran after the failed cleanup
    });

    it("keeps the build's exit code when the diagnostic itself fails", () => {
      const r = failing("TUGRA_BUILD_MEM oom_kill=1 oom=0 max=2147483648 peak=1", 137, "", { DRUNS: `${ok(50 * GIB)};` });
      expect(r.code).toBe(137);
    });

    it("the success path prints nothing of it", () => {
      const r = run({ DRUNS: ok(50 * GIB) }, 5 * GIB, [`true${buildFailedTail()}`], NONCE);
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("ran out of memory");
    });

    it("a build that prints the marker itself (no nonce, or another deploy's) does not set a reason, even when it then fails for another reason", () => {
      const forged = "TUGRA_FAILURE=build_oom";
      const other = `TUGRA_FAILURE=build_oom:${"f".repeat(32)}`;
      const r = failing(memLine(0, 0), 2, "", {}, `${forged}\n${other}`);
      expect(r.code).toBe(2);
      expect(r.out).toContain(forged);
      expect(parseFailureReason(r.out, NONCE)).toBeNull();
      expect(parseFailureEvidence(`TUGRA_EVIDENCE=oom_kill\nTUGRA_EVIDENCE=oom_kill:${"f".repeat(32)}\n`, NONCE)).toBeNull();
      // and without a nonce on the script the host prints no marker at all
      const bare = run({ DRUNS: `${ok(50 * GIB)};${memLine(2, 0)}` }, 5 * GIB, [`( exit 137 )${buildFailedTail()}`]);
      expect(bare.out).toContain("ran out of memory"); // the line is for the person reading; the machine-readable marker needs the nonce
      expect(bare.out).toContain("ran out of memory");
      expect(bare.out).not.toContain("TUGRA_FAILURE");
    });

    it("without an app slot every build invocation gets a cgroup name of its own", () => {
      const a = buildGuardSteps("prebuild", 5 * GIB, undefined, "a".repeat(32)).join("\n");
      const b = buildGuardSteps("prebuild", 5 * GIB, undefined, "b".repeat(32)).join("\n");
      expect(a).toContain(`TUGRA_BCG=bprebuild${"a".repeat(12)}`);
      expect(b).toContain(`TUGRA_BCG=bprebuild${"b".repeat(12)}`);
      expect(buildCgroupName("prebuild", "a".repeat(32))).not.toBe(buildCgroupName("prebuild", "b".repeat(32)));
      expect(buildCgroupName("prebuild")).toBe("bprebuild");
      expect(buildCgroupName("x".repeat(80), "a".repeat(32)).length).toBeLessThanOrEqual(49);
    });

    it("every deploy of an app asks for the same cgroup (the layer cache depends on it); another app asks for another", () => {
      const spec = { id: "appA", name: "w", image: null, port: 3000, env: {}, domain: null, source: "GIT", gitUrl: "https://g/x.git", gitBranch: "main", buildType: "DOCKERFILE" } as unknown as AppSpec;
      const slot = (sp: AppSpec, version: string) => /TUGRA_BCG=(c[a-f0-9]{24});/.exec(buildRunScript(sp, version))?.[1];
      expect(slot({ ...spec, markNonce: "a".repeat(32) }, "dep1")).toBe(stableCgroupName("appA"));
      expect(slot({ ...spec, markNonce: "b".repeat(32) }, "dep2")).toBe(stableCgroupName("appA"));
      expect(slot({ ...spec, id: "appB" }, "dep1")).toBe(stableCgroupName("appB"));
      expect(stableCgroupName("appA")).not.toBe(stableCgroupName("appB"));
      expect(buildRunScript(spec, "dep1")).toContain(`--cgroup-parent=${BUILD_SLICE}/$TUGRA_BCG `);
    });

    describe("the app's cgroup slot", () => {
      const stable = stableCgroupName("appA");
      const UNIQ = "a".repeat(32);
      const own = buildCgroupName("cmx1abc", UNIQ);
      const slotRun = (o: { flockRc?: number; guard?: string; before?: string[]; after?: string[]; path?: string }) => {
        const locks = mkdtempSync(join(dir, "locks-"));
        const bin = mkdtempSync(join(dir, "bin-"));
        if (o.flockRc !== undefined) {
          writeFileSync(join(bin, "flock"), `#!/bin/sh\nexit ${o.flockRc}\n`);
          chmodSync(join(bin, "flock"), 0o755);
        }
        const script = ["set -e", ...(o.before ?? []).map((l) => l.replaceAll("$LOCKS", locks)), ...buildGuardSteps("cmx1abc", 5 * GIB, undefined, UNIQ, stable, locks), 'echo "CGP=[$TUGRA_CGP]"', ...(o.after ?? [])].join("\n");
        const log = join(bin, "log");
        writeFileSync(log, "");
        const r = spawnSync("bash", ["-c", script], { env: { PATH: `${bin}:${dir}:${process.env.PATH}`, TUGRA_AGENT_IMAGE: "agent:1", CNT: join(bin, "cnt"), LOG: log, DRUNS: o.guard ?? ok(50 * GIB) }, encoding: "utf8" });
        return r.stdout + r.stderr;
      };

      it("uses the stable name when the slot is free", () => {
        expect(slotRun({ flockRc: 0 })).toContain(`CGP=[--cgroup-parent=${BUILD_SLICE}/${stable} ]`);
      });

      it("a second build of the app gets a cgroup of its own while the slot is taken", () => {
        const out = slotRun({ flockRc: 1 });
        expect(out).toContain(`CGP=[--cgroup-parent=${BUILD_SLICE}/${own} ]`);
        expect(out).toContain("another build of this app is running");
      });

      it("leaves a cgroup alone that still has processes in it", () => {
        const out = slotRun({ flockRc: 0, guard: `TUGRA_CGBUSY ${ok(50 * GIB)}` });
        expect(out).toContain(`CGP=[--cgroup-parent=${BUILD_SLICE}/${own} ]`);
      });

      const hasFlock = spawnSync("bash", ["-c", "command -v flock"]).status === 0;
      (hasFlock ? it : it.skip)("with the real flock: a held lock sends the next build to its own cgroup", () => {
        const held = slotRun({ before: [`( flock 7; sleep 3 ) 7>>$LOCKS/.cg-${stable}.lock & sleep 0.5`] });
        expect(held).toContain(`CGP=[--cgroup-parent=${BUILD_SLICE}/${own} ]`);
        expect(slotRun({})).toContain(`CGP=[--cgroup-parent=${BUILD_SLICE}/${stable} ]`);
      });

      it("the host scripts read the chosen name from the environment and ignore anything that is not one", () => {
        const root = mkdtempSync(join(dir, "cgenv-"));
        mkdirSync(join(root, BUILD_SLICE, stable), { recursive: true });
        writeFileSync(join(root, BUILD_SLICE, "memory.max"), "2147483648\n");
        writeFileSync(join(root, BUILD_SLICE, stable, "memory.events"), "oom 1\noom_kill 1\n");
        const mem = (name: string) => spawnSync("bash", ["-c", buildMemoryHostScript(null, root)], { env: { PATH: process.env.PATH, TUGRA_BCG: name }, encoding: "utf8" }).stdout.trim();
        expect(mem("../x")).toBe("");
        expect(mem("zzz")).toBe("");
        expect(mem("")).toBe("");
        expect(mem(stable)).toContain("oom_kill=1");
      });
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

    it("parses only a known reason with THIS deploy's nonce, the last one, on its own line", () => {
      expect(parseFailureReason(`noise\nTUGRA_FAILURE=build_oom:${NONCE}\n`, NONCE)).toBe("build_oom");
      expect(parseFailureReason("TUGRA_FAILURE=build_oom\n", NONCE)).toBeNull();
      expect(parseFailureReason(`TUGRA_FAILURE=build_oom:${"1".repeat(32)}\n`, NONCE)).toBeNull();
      expect(parseFailureReason(`TUGRA_FAILURE=nope:${NONCE}\n`, NONCE)).toBeNull();
      expect(parseFailureReason(`x TUGRA_FAILURE=build_oom:${NONCE}`, NONCE)).toBeNull();
      expect(parseFailureReason(`TUGRA_FAILURE=build_oom:${NONCE}\n`, undefined)).toBeNull(); // nothing to check against
      expect(parseFailureReason(`TUGRA_FAILURE=build_oom:${NONCE}\n`, "short")).toBeNull();
      expect(parseFailureReason("", NONCE)).toBeNull();
    });

    it("adds the plain line to a stored log that lost the host's one (a long build keeps only its head), never twice", () => {
      const cause = { reason: "build_oom" as const, evidence: null };
      const cut = withFailureNote("head of a long build", cause, NONCE);
      expect(cut).toContain("the build ran out of memory; move the build to a build server or free memory");
      expect(parseFailureReason(cut, NONCE)).toBe("build_oom");
      const full = `x\nTUGRA: the build ran out of memory (peak 1 MiB, shared build limit 1 MiB); move the build to a build server or free memory\nTUGRA_FAILURE=build_oom:${NONCE}`;
      expect(withFailureNote(full, cause, NONCE)).toBe(full);
      const kill = withFailureNote("head", { reason: null, evidence: "oom_kill" }, NONCE);
      expect(kill).toContain("a process was killed for memory during the build");
      expect(parseFailureEvidence(kill, NONCE)).toBe("oom_kill");
      expect(parseFailureReason(kill, NONCE)).toBeNull();
      expect(withFailureNote("plain", { reason: null, evidence: null }, NONCE)).toBe("plain");
      expect(withFailureNote("plain", cause, undefined)).toBe("plain");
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

  it("the operator's memory limit lowers the cap, never raises it, and leaves the script as it was when there is none", () => {
    const cap = (limit: number | null, freeMib: number) => {
      const lines = buildGuardHostScript(limit).split("\n").filter((l) => l.startsWith("max=") || l.startsWith('[ "$max"'));
      return Number(spawnSync("bash", ["-c", [`avail=${freeMib * 1048576}; cur=0`, ...lines, 'echo "$((max / 1048576))"'].join("\n")], { encoding: "utf8" }).stdout);
    };
    expect([cap(null, 8000), cap(2048, 8000), cap(16_384, 8000), cap(2048, 1500), cap(768, 8000), cap(2048, 100)]).toEqual([7680, 2048, 7680, 1180, 768, 768]);
    expect(buildGuardHostScript(null)).toBe(buildGuardHostScript());
    for (const bad of [0, 767, -1, Number.NaN, 2 ** 40]) expect(() => buildGuardHostScript(bad)).toThrow(/invalid memory limit/);
    const base = { id: "app1", name: "web", image: null, port: 3000, env: {}, domain: null, source: "GIT", gitUrl: "https://g/x.git", gitBranch: "main" } as unknown as AppSpec;
    const df = (over: object) => buildRunScript({ ...base, buildType: "DOCKERFILE", ...over } as AppSpec, "v1");
    expect(df({ buildMemoryLimitMb: null })).toBe(df({}));
    expect(df({ buildMemoryLimitMb: 2048 })).not.toBe(df({}));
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
    expect(df).toMatch(/docker build \$TUGRA_CGP.* \|\| \{ rc=\$\?; tugra_build_failed "\$rc" \|\| true; exit \$rc; \}/);
    expect(st).toMatch(/docker build \$TUGRA_CGP.* \|\| \{ rc=\$\?; tugra_build_failed "\$rc" \|\| true; exit \$rc; \}/);
    expect(df.indexOf("tugra_build_failed() {")).toBeLessThan(df.indexOf("docker build $TUGRA_CGP"));
    const inline = buildRunScript({ ...base, buildType: "DOCKERFILE", inlineDockerfile: "FROM scratch" } as AppSpec, "v1");
    expect(inline).toMatch(/\|\| \{ rc=\$\?; \{ rm -f [^;]+; \} \|\| true; tugra_build_failed "\$rc" \|\| true; exit \$rc; \}/);
    expect(spawnSync("bash", ["-n", "-c", inline]).status).toBe(0);
    expect(spawnSync("bash", ["-n", "-c", st]).status).toBe(0);
  });
});

describe("the host helpers get the build's cgroup name from the deploy shell", () => {
  it("every helper that reads or resets the cgroup forwards TUGRA_BCG (without it peak and OOM detection are silently lost)", () => {
    const script = [...buildGuardSteps("v1", 5 * 1024 ** 3, undefined, "a".repeat(32), stableCgroupName("app")), ...buildMeasureSteps("tugra_a:v1")].join("\n");
    const helpers = [...script.matchAll(/printf %s '([A-Za-z0-9+/=]{200,})' \| base64 -d \| bash/g)].map((m) => Buffer.from(m[1], "base64").toString("utf8"));
    expect(helpers.length).toBeGreaterThanOrEqual(3); // guard (reset), failure (OOM), measure (peak)
    for (const h of helpers) expect(h).toContain("-e TUGRA_BCG ");
  });
});
