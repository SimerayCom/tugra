import { spawnSync, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProbeScript, buildReapScript, buildRefreshScript, decideConverge, parseProbeOutput, parseRefreshOutput, plannedServices, reasonOfRefresh, type RefreshPlan } from "./stack-converge-script";
import { isBehind } from "./stack-converge.service";

const BASH = execFileSync("sh", ["-c", "command -v bash"]).toString().trim();
const U = "a".repeat(64);
const A = "b".repeat(64);
const H = "c".repeat(64);
const ATT = "abcdef0123456789";
const basePlan: RefreshPlan = { project: "tugra", version: "0.1.0-beta.20", attemptId: ATT, refreshUpdater: true, refreshAgent: true, updaterDigest: U, agentDigest: A, hostFilesDigest: H };

describe("decideConverge (what lags the hub)", () => {
  it("an updater or agent on an OLDER release lags; the same or a newer one does not; unknown/unparseable never triggers anything", () => {
    const d = (updaterVersion: string | null, agentVersion: string | null, updaterPresent = true) =>
      decideConverge({ own: "0.1.0-beta.20", updaterVersion, updaterPresent, agentVersion }, isBehind);
    expect(d("0.1.0-beta.17", "0.1.0-beta.18")).toEqual({ refreshUpdater: true, refreshAgent: true });
    expect(d("0.1.0-beta.20", "0.1.0-beta.19")).toEqual({ refreshUpdater: false, refreshAgent: true });
    expect(d("0.1.0-beta.19", "0.1.0-beta.20")).toEqual({ refreshUpdater: true, refreshAgent: false });
    expect(d("0.1.0-beta.20", "0.1.0-beta.20")).toEqual({ refreshUpdater: false, refreshAgent: false });
    expect(d("0.1.0-beta.21", "0.2.0")).toEqual({ refreshUpdater: false, refreshAgent: false }); // never "downgrade" the helpers
    expect(d(null, null)).toEqual({ refreshUpdater: false, refreshAgent: false }); // a source build / unlabeled image
    expect(d("garbage", "dev")).toEqual({ refreshUpdater: false, refreshAgent: false });
    expect(d("0.1.0-beta.1", "0.1.0-beta.18", false)).toEqual({ refreshUpdater: false, refreshAgent: true }); // no updater container: nothing to refresh
  });
});

describe("parseProbeOutput", () => {
  it("reads the version label; falls back to a version-looking tag; never trusts odd values", () => {
    expect(parseProbeOutput("TUGRA_PROBE updater=present\nTUGRA_PROBE version=0.1.0-beta.17\nTUGRA_PROBE image=ghcr.io/simeraycom/tugra-updater:0.1.0-beta.17\nTUGRA_PROBE running=true\n")).toEqual({
      present: true,
      version: "0.1.0-beta.17",
      image: "ghcr.io/simeraycom/tugra-updater:0.1.0-beta.17",
      running: true,
      agent: null,
      helpers: [],
    });
    expect(parseProbeOutput("TUGRA_PROBE updater=present\nTUGRA_PROBE version=<no value>\nTUGRA_PROBE image=ghcr.io/simeraycom/tugra-updater:0.1.0-beta.12\nTUGRA_PROBE running=false").version).toBe("0.1.0-beta.12");
    expect(parseProbeOutput("TUGRA_PROBE updater=present\nTUGRA_PROBE version=\nTUGRA_PROBE image=tugra-updater:latest").version).toBeNull();
    expect(parseProbeOutput("TUGRA_PROBE updater=present\nTUGRA_PROBE version=1.0.0; rm -rf /\nTUGRA_PROBE image=x").version).toBeNull();
    expect(parseProbeOutput("TUGRA_PROBE updater=absent")).toEqual({ present: false, version: null, image: null, running: false, agent: null, helpers: [] });
    expect(parseProbeOutput("docker: command not found")).toEqual({ present: false, version: null, image: null, running: false, agent: null, helpers: [] });
  });

  it("reads the updater AND the agent container (present, running, version), each on its own lines", () => {
    const p = parseProbeOutput("TUGRA_PROBE updater=present\nTUGRA_PROBE version=0.1.0-beta.20\nTUGRA_PROBE image=x\nTUGRA_PROBE running=false\nTUGRA_PROBE agent=present\nTUGRA_PROBE agentversion=0.1.0-beta.19\nTUGRA_PROBE agentimage=y\nTUGRA_PROBE agentrunning=true\n");
    expect(p).toMatchObject({ present: true, running: false, version: "0.1.0-beta.20", agent: { present: true, running: true, version: "0.1.0-beta.19" } });
    expect(parseProbeOutput("TUGRA_PROBE updater=absent\nTUGRA_PROBE agent=absent\n").agent).toEqual({ present: false, running: false, version: null });
  });
});

describe("the restart helper's trace (why a recreate did not happen)", () => {
  const ID = "a".repeat(64);
  it("the probe lists helpers by LABEL only, reports their result, and removes nothing", () => {
    const p = buildProbeScript("tugra");
    expect(p).toContain('--filter "label=io.tugra.refresh=1" --filter "label=io.tugra.project=$P"');
    expect(p).toContain("docker logs --tail");
    expect(p).not.toMatch(/docker (rm|container prune|stop|kill)/);
    expect(buildRefreshScript(basePlan)).not.toMatch(/docker run -d --rm/);
  });

  it("parses id:attempt:status:exit, a fixed helper code and a class of what it logged", () => {
    const out = [`TUGRA_PROBE helper=${ID}:${ATT}:exited:1`, `TUGRA_PROBE helpercode=${ID}:TUGRA_HELPER up=1`, `TUGRA_PROBE helperdiag=${ID}:name_conflict`, "TUGRA_PROBE updater=present", "TUGRA_PROBE version=0.1.0-beta.17", "TUGRA_PROBE image=x", ""].join("\n");
    expect(parseProbeOutput(out).helpers).toEqual([{ id: ID, attempt: ATT, status: "exited", exitCode: 1, code: "up-failed", log: "a container name or resource conflict" }]);
    const stack = [`TUGRA_PROBE helper=${ID}:${ATT}:exited:5`, `TUGRA_PROBE helpercode=${ID}:TUGRA_HELPER error=stack-mismatch`, `TUGRA_PROBE helperdiag=${ID}:unknown`, `TUGRA_PROBE helperlog=${ID}:nothing special`].join("\n");
    expect(parseProbeOutput(stack).helpers[0]).toMatchObject({ code: "stack-mismatch", log: "nothing special" });
    expect(parseProbeOutput(`TUGRA_PROBE helper=${ID}:${ATT}:running:0`).helpers[0]).toMatchObject({ status: "running", exitCode: 0 });
    expect(parseProbeOutput("TUGRA_PROBE helper=not-an-id:x:running:0").helpers).toEqual([]);
  });

  it("an unclassified excerpt is plain characters and REDACTED: no credential reaches the parsed probe", () => {
    const out = `TUGRA_PROBE helper=${ID}:${ATT}:exited:1\nTUGRA_PROBE helperdiag=${ID}:unknown\nTUGRA_PROBE helperlog=${ID}:Error https://deploy:hunter2-s3cret@ghcr.io/x TOKEN=ghp_AbCdEf1234567890AbCdEf1234567890\n`;
    const log = parseProbeOutput(out).helpers[0].log;
    expect(log).not.toContain("hunter2-s3cret");
    expect(log).not.toContain("ghp_AbCdEf");
    expect(parseProbeOutput(`TUGRA_PROBE helper=${ID}:${ATT}:exited:1\nTUGRA_PROBE helperdiag=${ID}:unknown\nTUGRA_PROBE helperlog=${ID}:$(id) \`x\`\n`).helpers[0].log).toBe("");
  });

  it("the reap script removes only EXITED helpers that carry the helper label AND this project's label, by validated id", () => {
    const r = buildReapScript("tugra", [ID.slice(0, 12), ID]);
    expect(r).toContain('"io.tugra.refresh"');
    expect(r).toContain('"io.tugra.project"');
    expect(r).toMatch(/exited\|dead\) docker rm "\$H"/);
    expect(r).not.toMatch(/docker rm -f|container prune/);
    expect(() => buildReapScript("tugra", ["x; id"])).toThrow(/container id/);
    expect(() => buildReapScript("tu gra", [ID])).toThrow();
    expect(spawnSync(BASH, ["-n"], { input: r, encoding: "utf8" }).status).toBe(0);
  });

  it("a failing pull carries a FIXED class, not the raw output; the first error wins", () => {
    expect(parseRefreshOutput(4, "TUGRA_STEP diag=disk_full\nTUGRA_STEP error=pull-updater\n")).toMatchObject({ ok: false, error: "pull-updater", detail: "no space left on the disk" });
    expect(parseRefreshOutput(4, "TUGRA_STEP error=version-mismatch:ghcr.io/x/y:0.1.0-beta.1\nTUGRA_STEP error=pull-updater\n").error).toMatch(/^version-mismatch/);
    expect(parseRefreshOutput(0, "TUGRA_STEP hostfiles=failed\nTUGRA_STEP hfdiag=registry_denied\nTUGRA_STEP scheduled=agent\n")).toMatchObject({ ok: true, hostFiles: "failed", hostFilesDetail: "the registry refused the request (denied or unauthorized)" });
    const leaked = parseRefreshOutput(4, "TUGRA_STEP diag=unknown\nTUGRA_STEP detail=Error https://u:pw-1234567@r.example TOKEN=abcd1234\nTUGRA_STEP error=pull-updater\n");
    expect(JSON.stringify(leaked)).not.toContain("pw-1234567");
    expect(JSON.stringify(leaked)).not.toContain("abcd1234");
  });

  it("maps each refresh error to a machine reason", () => {
    expect(reasonOfRefresh({ error: "pull-updater" })).toBe("pull_failed");
    expect(reasonOfRefresh({ error: "pull-agent" })).toBe("pull_failed");
    expect(reasonOfRefresh({ error: "version-mismatch:r:1" })).toBe("version_mismatch");
    expect(reasonOfRefresh({ error: "no-updater-container" })).toBe("no_updater_container");
    expect(reasonOfRefresh({ error: "no-checkout-path" })).toBe("no_checkout_path");
    expect(reasonOfRefresh({ error: "helper-start" })).toBe("helper_start_failed");
    expect(reasonOfRefresh({ error: "stack-mismatch:env" })).toBe("stack_mismatch");
    expect(reasonOfRefresh({ error: "lock-busy" })).toBe("lock_busy");
    expect(reasonOfRefresh({ error: "refresh-running" })).toBe("refresh_running");
    expect(reasonOfRefresh({ error: "exit 1" })).toBe("agent_error");
  });
});

describe("buildRefreshScript (the exact commands)", () => {
  it("is valid bash for every combination", () => {
    for (const refreshUpdater of [true, false])
      for (const refreshAgent of [true, false]) {
        if (!refreshUpdater && !refreshAgent) continue;
        for (const withHost of [true, false]) {
          const script = buildRefreshScript({ ...basePlan, refreshUpdater, refreshAgent, hostFilesDigest: withHost ? H : undefined });
          expect(spawnSync(BASH, ["-n"], { input: script, encoding: "utf8" }).status).toBe(0);
        }
      }
    expect(spawnSync(BASH, ["-n"], { input: buildProbeScript("tugra"), encoding: "utf8" }).status).toBe(0);
  });

  it("pulls the agent ONLY by its signed per-platform digest and the updater by its signed index digest; the agent needs a digest", () => {
    const s = buildRefreshScript(basePlan);
    expect(s).toContain(`pull_release "$UPD_REPO" '${U}'`);
    expect(s).toContain(`pull_release "$AGENT_REPO" '${A}'`);
    expect(s).toContain('docker pull "$repo@sha256:$d"');
    expect(s).toContain(`"TUGRA_STEP error=version-mismatch`);
    expect(() => buildRefreshScript({ ...basePlan, agentDigest: undefined })).toThrow(/signed platform digest/);
    // an updater-only refresh is allowed without digests (plain tag pull; the updater index never failed)
    expect(buildRefreshScript({ ...basePlan, refreshAgent: false, agentDigest: undefined, updaterDigest: undefined, hostFilesDigest: undefined })).toContain(`pull_release "$UPD_REPO" ''`);
  });

  it("recreates only the lagging services through a detached, LABELLED, per-attempt helper that runs the release's helper library; never compose pull/down/rm/stop in the script", () => {
    expect(plannedServices(basePlan)).toEqual(["tugra-updater", "agent"]);
    expect(plannedServices({ refreshUpdater: false, refreshAgent: true })).toEqual(["agent"]);
    const s = buildRefreshScript(basePlan);
    expect(s).toContain(`HNAME='tugra-updater-refresh-${ATT}'`);
    expect(s).toMatch(/docker run -d --name "\$HNAME" --label io\.tugra\.refresh=1 --label "io\.tugra\.project=\$P" --label "io\.tugra\.attempt=\$ATTEMPT" /);
    expect(s).toContain("refreshhelper_run");
    expect(s).toMatch(/"\$LOCKDIR" "\$HNAME" tugra-updater agent 2>&1\)"/);
    expect(s).not.toMatch(/compose (pull|down|stop|rm|kill|restart|up)/);
    expect(s).not.toMatch(/postgres|redis|hub-api/);
    const onlyAgent = buildRefreshScript({ ...basePlan, refreshUpdater: false });
    expect(onlyAgent).toMatch(/"\$HNAME" agent 2>&1\)"/);
    expect(onlyAgent).not.toMatch(/"\$HNAME" tugra-updater/);
  });

  it("never force-removes a container it does not own: no `rm -f` of anything but its own just-created helper, no name-based removal", () => {
    const s = buildRefreshScript(basePlan);
    const rms = s.split("\n").filter((l) => /docker (rm|container prune)/.test(l));
    expect(rms.some((l) => l.includes("container prune") && l.includes("io.tugra.refresh=1") && l.includes("io.tugra.project=$P") && l.includes("until=24h"))).toBe(true);
    for (const l of rms.filter((x) => !x.includes("container prune"))) expect(l).toMatch(/docker rm -f "\$HNAME"/);
    expect(s).toContain('--filter status=running');
    expect(s).toContain("error=refresh-running");
  });

  it("takes the HOST lock before anything is changed, verifies the install under it, applies host files, and only then starts the helper and hands the lock over", () => {
    const s = buildRefreshScript(basePlan);
    const at = (needle: string) => s.indexOf(needle);
    expect(at("stacklock_acquire")).toBeGreaterThan(at("pull_release"));
    expect(at("stackcheck_verify")).toBeGreaterThan(at("stacklock_acquire"));
    expect(at("--apply-host-files")).toBeGreaterThan(at("stackcheck_verify"));
    expect(at("docker run -d --name")).toBeGreaterThan(at("--apply-host-files"));
    expect(at("stacklock_handoff")).toBeGreaterThan(at("docker run -d --name"));
    expect(s).toContain("trap release_lock EXIT");
    expect(s).toContain("error=lock-busy");
    expect(s).toContain("error=stack-mismatch");
  });

  it("applies the signed host files in the NEW updater image only for a lagging updater, before the recreate", () => {
    const s = buildRefreshScript(basePlan);
    const hf = s.indexOf("--apply-host-files");
    expect(hf).toBeGreaterThan(-1);
    expect(s).toContain("/opt/tugra/scripts/update.sh --apply-host-files \"$VERSION\" 'cccccccc");
    expect(s).toContain('-e TUGRA_REPO_DIR="$SRC"');
    expect(hf).toBeGreaterThan(s.indexOf("pull_release"));
    expect(hf).toBeLessThan(s.indexOf("docker run -d --name"));
    expect(buildRefreshScript({ ...basePlan, hostFilesDigest: undefined })).not.toContain("--apply-host-files");
  });

  it("rejects anything that is not a plain version / 64-hex digest / compose project / attempt id (nothing reaches the shell unvalidated)", () => {
    expect(() => buildRefreshScript({ ...basePlan, version: "1.0.0; reboot" })).toThrow();
    expect(() => buildRefreshScript({ ...basePlan, updaterDigest: "abc" })).toThrow();
    expect(() => buildRefreshScript({ ...basePlan, agentDigest: "$(id)" })).toThrow();
    expect(() => buildRefreshScript({ ...basePlan, hostFilesDigest: "x".repeat(64) })).toThrow();
    expect(() => buildRefreshScript({ ...basePlan, project: "tu gra" })).toThrow();
    expect(() => buildRefreshScript({ ...basePlan, updaterRepo: "ghcr.io/x/y;id" })).toThrow();
    expect(() => buildRefreshScript({ ...basePlan, attemptId: "abc; id" })).toThrow(/attempt id/);
    expect(() => buildProbeScript("a;b")).toThrow();
    expect(() => buildRefreshScript({ ...basePlan, refreshUpdater: false, refreshAgent: false })).toThrow(/nothing to refresh/);
  });

  describe("run against a docker shim (runner-independent)", () => {
    const dir = mkdtempSync(join(tmpdir(), "converge-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const CID64 = "d".repeat(64);
    // docker: logs everything; ps -aq prints a container id (unless SHIM_NO_UPDATER); inspect answers the mount/label/id queries.
    // `run --rm ... bash -c <lib snippet>` (the release image's own libraries) is answered by what the snippet is about.
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/bash
echo "docker $*" >> "$SHIM_LOG"
case "$1" in
  ps) case "$*" in *label=io.tugra.refresh*) [ -n "$SHIM_HELPER_RUNNING" ] && echo helper1; exit 0 ;; esac
      case "$*" in *service=agent*) echo agentcid; exit 0 ;; esac; [ -n "$SHIM_NO_UPDATER" ] || echo cid1; exit 0 ;;
  inspect) case "$*" in *working_dir*) echo "\${SHIM_AGENT_WD-/srv/tugra/deploy}"; exit 0 ;; esac; echo "\${SHIM_SRC-/srv/tugra}"; exit 0 ;;
  pull) [ -n "$SHIM_PULL_FAIL" ] && { echo "\${SHIM_PULL_OUT:-pull failed}" >&2; exit 1; }; exit 0 ;;
  image) case "$*" in *"{{.Id}}"*) echo "sha256:imgid"; exit 0 ;; *) echo "\${SHIM_LABEL:-0.1.0-beta.20}"; exit 0 ;; esac ;;
  container) exit 0 ;;
  rm) exit 0 ;;
  run)
    case "$*" in
      *--apply-host-files*) [ -n "$SHIM_HF_FAIL" ] && { echo "\${SHIM_HF_OUT:-failed}"; exit 1; }; exit 0 ;;
      *stacklock_acquire*) exit "\${SHIM_LOCK_RC:-0}" ;;
      *stackcheck_verify*) [ -n "$SHIM_MISMATCH" ] && { echo "TUGRA_STEP error=stack-mismatch:$SHIM_MISMATCH"; exit 1; }; exit 0 ;;
      *stacklock_handoff*) exit "\${SHIM_HANDOFF_RC:-0}" ;;
      *stacklock_release*) exit 0 ;;
      *"-d --name"*) [ -n "$SHIM_HELPER_FAIL" ] && { echo "\${SHIM_HELPER_OUT:-boom}" >&2; exit 1; }; echo "${CID64}"; exit 0 ;;
    esac; exit 0 ;;
esac
exit 0
`,
    );
    chmodSync(join(bin, "docker"), 0o755);
    const exec = (plan: RefreshPlan, env: Record<string, string> = {}) => {
      const log = join(dir, `log-${Math.random().toString(36).slice(2)}`);
      writeFileSync(log, "");
      const r = spawnSync(BASH, ["-c", buildRefreshScript(plan)], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, SHIM_LOG: log, ...env } as NodeJS.ProcessEnv });
      return { r, calls: readFileSync(log, "utf8").split("\n").filter(Boolean), res: parseRefreshOutput(r.status ?? -1, r.stdout) };
    };
    const helperRun = (calls: string[]) => calls.find((c) => c.startsWith("docker run -d --name")) as string;

    it("happy path: pulls by digest, tags, locks, verifies, applies host files, schedules the labelled helper, hands the lock over", () => {
      const { calls, res } = exec(basePlan);
      expect(res).toEqual({ ok: true, scheduled: ["tugra-updater", "agent"], hostFiles: "applied", error: null, detail: null, hostFilesDetail: null, container: CID64 });
      expect(calls).toContain(`docker pull ghcr.io/simeraycom/tugra-updater@sha256:${U}`);
      expect(calls).toContain(`docker pull ghcr.io/simeraycom/tugra-agent@sha256:${A}`);
      expect(calls).toContain("docker tag sha256:imgid ghcr.io/simeraycom/tugra-updater:0.1.0-beta.20");
      expect(calls).toContain("docker tag sha256:imgid ghcr.io/simeraycom/tugra-agent:0.1.0-beta.20");
      const idx = (needle: string) => calls.findIndex((c) => c.includes(needle));
      expect(idx("stacklock_acquire")).toBeGreaterThan(-1);
      expect(idx("stackcheck_verify")).toBeGreaterThan(idx("stacklock_acquire"));
      expect(idx("--apply-host-files")).toBeGreaterThan(idx("stackcheck_verify"));
      expect(idx("-d --name")).toBeGreaterThan(idx("--apply-host-files"));
      expect(idx("stacklock_handoff")).toBeGreaterThan(idx("-d --name"));
      expect(calls.some((c) => c.includes("stacklock_release"))).toBe(false); // handed over, not released
      const helper = helperRun(calls);
      expect(helper).toContain(`--name tugra-updater-refresh-${ATT}`);
      expect(helper).toContain(`--label io.tugra.attempt=${ATT}`);
      expect(helper).toContain("--label io.tugra.project=tugra");
      expect(helper).toContain("-v /srv/tugra:/srv/tugra");
      expect(helper).toMatch(/_ \/srv\/tugra tugra 0\.1\.0-beta\.20 \/srv\/tugra\/backups\/\.tugra-stack\.lock tugra-updater-refresh-abcdef0123456789 tugra-updater agent$/);
      // the agent runs no compose and force-removes nothing
      expect(calls.some((c) => /docker compose|docker (stop|restart|kill)|docker rm/.test(c))).toBe(false);
    });

    it("a lock held by someone else (an update, another refresh) changes NOTHING: no verify, no host files, no helper", () => {
      const { calls, res } = exec(basePlan, { SHIM_LOCK_RC: "1" });
      expect(res).toMatchObject({ ok: false, error: "lock-busy" });
      expect(reasonOfRefresh(res)).toBe("lock_busy");
      expect(calls.some((c) => c.includes("--apply-host-files") || c.includes("-d --name") || c.includes("stackcheck_verify"))).toBe(false);
    });

    it("a still-running helper of this project blocks a new refresh before the lock is even tried (and is never touched)", () => {
      const { calls, res } = exec(basePlan, { SHIM_HELPER_RUNNING: "1" });
      expect(res).toMatchObject({ ok: false, error: "refresh-running" });
      expect(calls.some((c) => c.includes("stacklock_acquire") || /docker rm/.test(c))).toBe(false);
    });

    it("an install whose .env, compose project, images or live hub disagree about the release is left alone (nothing applied or recreated), lock released", () => {
      for (const what of ["env", "project", "images", "hub"]) {
        const { calls, res } = exec(basePlan, { SHIM_MISMATCH: what });
        expect(res).toMatchObject({ ok: false, error: `stack-mismatch:${what}` });
        expect(reasonOfRefresh(res)).toBe("stack_mismatch");
        expect(calls.some((c) => c.includes("--apply-host-files") || c.includes("-d --name"))).toBe(false);
        expect(calls.some((c) => c.includes("stacklock_release"))).toBe(true);
      }
    });

    it("a handoff that fails removes only the helper it just created and releases nothing it does not hold", () => {
      const { calls, res } = exec(basePlan, { SHIM_HANDOFF_RC: "1" });
      expect(res).toMatchObject({ ok: false, error: "lock-error" });
      expect(calls.filter((c) => c.startsWith("docker rm"))).toEqual([`docker rm -f tugra-updater-refresh-${ATT}`]);
    });

    it("a pulled image whose version label is another release aborts BEFORE anything is changed (no lock, no host files, no helper)", () => {
      const { calls, res } = exec(basePlan, { SHIM_LABEL: "0.1.0-beta.18" });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/version-mismatch/);
      expect(calls.some((c) => c.includes("--apply-host-files") || c.startsWith("docker run") || c.includes("stacklock"))).toBe(false);
      expect(calls.some((c) => c.startsWith("docker tag "))).toBe(false);
    });

    it("a failed pull aborts with nothing changed, and says WHY in the fixed vocabulary, never raw", () => {
      const { calls, res } = exec(basePlan, { SHIM_PULL_FAIL: "1", SHIM_PULL_OUT: "write /var/lib/docker/x: no space left on device" });
      expect(res).toMatchObject({ ok: false, error: "pull-updater", detail: "no space left on the disk" });
      expect(calls.some((c) => c.startsWith("docker run"))).toBe(false);
    });

    it("unclassified pull output is reduced to plain characters and redacted before the hub keeps it", () => {
      const { r, res } = exec(basePlan, { SHIM_PULL_FAIL: "1", SHIM_PULL_OUT: "Error: https://deploy:hunter2-s3cret@ghcr.io/v2/x PASSWORD=topsecret123 `id` $(id)" });
      expect(r.stdout).toContain("TUGRA_STEP diag=unknown");
      expect(JSON.stringify(res)).not.toContain("hunter2-s3cret");
      expect(JSON.stringify(res)).not.toContain("topsecret123");
      expect(r.stdout).not.toMatch(/[`$()]{2}/);
    });

    it("failed host files do not stop the refresh (the image refresh still helps) and are reported with a class", () => {
      const { res } = exec(basePlan, { SHIM_HF_FAIL: "1", SHIM_HF_OUT: "write failed: no space left on device" });
      expect(res).toMatchObject({ ok: true, hostFiles: "failed", hostFilesDetail: "no space left on the disk", scheduled: ["tugra-updater", "agent"] });
    });

    it("no updater container / no checkout path are reported, nothing is pulled", () => {
      const a = exec(basePlan, { SHIM_NO_UPDATER: "1" });
      expect(a.res).toMatchObject({ ok: false, error: "no-updater-container" });
      expect(a.calls.some((c) => c.startsWith("docker pull"))).toBe(false);
      const b = exec(basePlan, { SHIM_SRC: "", SHIM_AGENT_WD: "" });
      expect(b.res).toMatchObject({ ok: false, error: "no-checkout-path" });
    });

    it("an AGENT-only lag on an install without an updater container is refreshed: the checkout comes from the agent's compose working-dir, the helper image is the release updater image", () => {
      const plan: RefreshPlan = { ...basePlan, refreshUpdater: false, hostFilesDigest: undefined };
      const { calls, res } = exec(plan, { SHIM_NO_UPDATER: "1", SHIM_AGENT_WD: "/opt/stack/deploy" });
      expect(res).toMatchObject({ ok: true, scheduled: ["agent"], hostFiles: null, error: null });
      expect(calls).toContain(`docker pull ghcr.io/simeraycom/tugra-updater@sha256:${U}`);
      expect(calls).toContain(`docker pull ghcr.io/simeraycom/tugra-agent@sha256:${A}`);
      const helper = helperRun(calls);
      expect(helper).toContain("-v /opt/stack:/opt/stack");
      expect(helper).toMatch(/\/opt\/stack\/backups\/\.tugra-stack\.lock tugra-updater-refresh-abcdef0123456789 agent$/);
      // a working dir that is not <checkout>/deploy is refused rather than guessed
      expect(exec(plan, { SHIM_NO_UPDATER: "1", SHIM_AGENT_WD: "/opt/stack/elsewhere" }).res).toMatchObject({ ok: false, error: "no-checkout-path" });
    });

    it("a helper that cannot be started is a failure (nothing was recreated), with a class, and the lock is released", () => {
      const r = exec(basePlan, { SHIM_HELPER_FAIL: "1", SHIM_HELPER_OUT: "docker: Error response from daemon: Conflict. The container name is already in use" });
      expect(r.res).toMatchObject({ ok: false, error: "helper-start", detail: "a container name or resource conflict" });
      expect(r.calls.some((c) => c.includes("stacklock_release"))).toBe(true);
    });
  });
});

describe("parseRefreshOutput", () => {
  it("success needs exit 0 AND a scheduled line", () => {
    expect(parseRefreshOutput(0, "TUGRA_STEP scheduled=agent\n").ok).toBe(true);
    expect(parseRefreshOutput(0, "").ok).toBe(false);
    expect(parseRefreshOutput(4, "TUGRA_STEP error=pull-agent\n")).toMatchObject({ ok: false, error: "pull-agent" });
  });
});
