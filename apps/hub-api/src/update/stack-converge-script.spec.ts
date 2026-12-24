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
      legacyHelper: null,
    });
    expect(parseProbeOutput("TUGRA_PROBE updater=present\nTUGRA_PROBE version=<no value>\nTUGRA_PROBE image=ghcr.io/simeraycom/tugra-updater:0.1.0-beta.12\nTUGRA_PROBE running=false").version).toBe("0.1.0-beta.12");
    expect(parseProbeOutput("TUGRA_PROBE updater=present\nTUGRA_PROBE version=\nTUGRA_PROBE image=tugra-updater:latest").version).toBeNull();
    expect(parseProbeOutput("TUGRA_PROBE updater=present\nTUGRA_PROBE version=1.0.0; rm -rf /\nTUGRA_PROBE image=x").version).toBeNull();
    expect(parseProbeOutput("TUGRA_PROBE updater=absent")).toEqual({ present: false, version: null, image: null, running: false, agent: null, helpers: [], legacyHelper: null });
    expect(parseProbeOutput("docker: command not found")).toEqual({ present: false, version: null, image: null, running: false, agent: null, helpers: [], legacyHelper: null });
  });

  it("reads the updater AND the agent container (present, running, version), each on its own lines", () => {
    const p = parseProbeOutput("TUGRA_PROBE updater=present\nTUGRA_PROBE version=0.1.0-beta.20\nTUGRA_PROBE image=x\nTUGRA_PROBE running=false\nTUGRA_PROBE agent=present\nTUGRA_PROBE agentversion=0.1.0-beta.19\nTUGRA_PROBE agentimage=y\nTUGRA_PROBE agentrunning=true\n");
    expect(p).toMatchObject({ present: true, running: false, version: "0.1.0-beta.20", agent: { present: true, running: true, version: "0.1.0-beta.19" } });
    expect(parseProbeOutput("TUGRA_PROBE updater=absent\nTUGRA_PROBE agent=absent\n").agent).toEqual({ present: false, running: false, version: null });
  });

  it("reports a helper of an OLDER updater (unlabelled, fixed name) so the hub can wait for it", () => {
    expect(parseProbeOutput("TUGRA_PROBE legacyhelper=running\nTUGRA_PROBE updater=absent").legacyHelper).toBe("running");
    expect(parseProbeOutput("TUGRA_PROBE legacyhelper=bad value\nTUGRA_PROBE updater=absent").legacyHelper).toBeNull();
  });
});

describe("the restart helper's trace (why a recreate did not happen)", () => {
  const ID = "a".repeat(64);
  it("the probe lists helpers by LABEL only, reports their labels and fixed log lines, and removes nothing", () => {
    const p = buildProbeScript("tugra");
    expect(p).toContain('--filter "label=io.tugra.refresh=1" --filter "label=io.tugra.project=$P"');
    expect(p).toContain("io.tugra.target");
    expect(p).toContain("io.tugra.services");
    expect(p).toContain("grep '^TUGRA_HELPER '"); // only the helper's own fixed-vocabulary lines are read back, never its raw output
    expect(p).not.toMatch(/docker (rm|container prune|stop|kill)/);
    expect(buildRefreshScript(basePlan)).not.toMatch(/docker run -d --rm/);
  });

  it("parses id:attempt:status:exit, the labels, and the helper's own lines (code, class)", () => {
    const out = [`TUGRA_PROBE helper=${ID}:${ATT}:exited:1`, `TUGRA_PROBE helperlabels=${ID}:0.1.0-beta.20:tugra-updater,agent`, `TUGRA_PROBE helperlines=${ID}:locked;verified;hostfiles=applied;up=1 diag=name_conflict;`, "TUGRA_PROBE updater=present", "TUGRA_PROBE version=0.1.0-beta.17", "TUGRA_PROBE image=x", ""].join("\n");
    expect(parseProbeOutput(out).helpers).toEqual([{ id: ID, attempt: ATT, status: "exited", exitCode: 1, code: "up-failed", log: "a container name or resource conflict", target: "0.1.0-beta.20", services: ["tugra-updater", "agent"] }]);
    const mismatch = [`TUGRA_PROBE helper=${ID}:${ATT}:exited:5`, `TUGRA_PROBE helperlines=${ID}:locked;error=stack-mismatch:env;`].join("\n");
    expect(parseProbeOutput(mismatch).helpers[0]).toMatchObject({ code: "stack-mismatch", log: "" });
    expect(parseProbeOutput(`TUGRA_PROBE helper=${ID}:${ATT}:exited:3\nTUGRA_PROBE helperlines=${ID}:error=lock-busy;`).helpers[0].code).toBe("lock-busy");
    expect(parseProbeOutput(`TUGRA_PROBE helper=${ID}:${ATT}:running:0`).helpers[0]).toMatchObject({ status: "running", exitCode: 0, services: [] });
    expect(parseProbeOutput("TUGRA_PROBE helper=not-an-id:x:running:0").helpers).toEqual([]);
  });

  it("labels are validated: only known services, a plain release string", () => {
    const h = parseProbeOutput(`TUGRA_PROBE helper=${ID}:${ATT}:running:0\nTUGRA_PROBE helperlabels=${ID}:0.1.0-beta.20:tugra-updater,postgres,agent`).helpers[0];
    expect(h.services).toEqual(["tugra-updater", "agent"]);
    expect(parseProbeOutput(`TUGRA_PROBE helper=${ID}:${ATT}:running:0\nTUGRA_PROBE helperlabels=${ID}:$(id):agent`).helpers[0].target).toBeNull();
  });

  it("an unknown or secret-shaped log line is never kept: no excerpt exists any more, only classes", () => {
    const out = `TUGRA_PROBE helper=${ID}:${ATT}:exited:1\nTUGRA_PROBE helperlines=${ID}:up=1 diag=unknown;password: short-secret;\n`;
    const h = parseProbeOutput(out).helpers[0];
    expect(JSON.stringify(h)).not.toContain("short-secret");
    expect(h.log).toBe("an error the hub does not recognise");
    expect(parseProbeOutput(`TUGRA_PROBE helper=${ID}:${ATT}:exited:1\nTUGRA_PROBE helperlines=${ID}:$(id) \`x\`\n`).helpers[0].code).toBeNull();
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

  it("a failing pull carries a FIXED class, never raw text (a stray detail= line is ignored); the first error wins", () => {
    expect(parseRefreshOutput(4, "TUGRA_STEP diag=disk_full\nTUGRA_STEP error=pull-updater\n")).toMatchObject({ ok: false, error: "pull-updater", detail: "no space left on the disk" });
    expect(parseRefreshOutput(4, "TUGRA_STEP diag=unknown\nTUGRA_STEP error=pull-updater\n").detail).toBe("an error the hub does not recognise");
    expect(parseRefreshOutput(4, "TUGRA_STEP error=version-mismatch\nTUGRA_STEP error=pull-updater\n").error).toBe("version-mismatch");
    const leaked = parseRefreshOutput(4, "TUGRA_STEP diag=unknown\nTUGRA_STEP detail=Error https://u:pw-1234567@r.example TOKEN=abcd1234 password: tiny\nTUGRA_STEP error=pull-updater\n");
    expect(JSON.stringify(leaked)).not.toMatch(/pw-1234567|abcd1234|tiny/);
  });

  it("maps each refresh error to a machine reason", () => {
    expect(reasonOfRefresh({ error: "pull-updater" })).toBe("pull_failed");
    expect(reasonOfRefresh({ error: "pull-agent" })).toBe("pull_failed");
    expect(reasonOfRefresh({ error: "version-mismatch" })).toBe("version_mismatch");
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
    expect(buildRefreshScript({ ...basePlan, refreshAgent: false, agentDigest: undefined, updaterDigest: undefined, hostFilesDigest: undefined })).toContain(`pull_release "$UPD_REPO" ''`);
  });

  it("starts ONE labelled, per-attempt helper that runs the release's helper library with the exact service list, and does nothing else to the host itself", () => {
    expect(plannedServices(basePlan)).toEqual(["tugra-updater", "agent"]);
    expect(plannedServices({ refreshUpdater: false, refreshAgent: true })).toEqual(["agent"]);
    const s = buildRefreshScript(basePlan);
    expect(s).toContain(`HNAME='tugra-updater-refresh-${ATT}'`);
    expect(s).toMatch(/docker run -d --name "\$HNAME" --label io\.tugra\.refresh=1 --label "io\.tugra\.project=\$P" --label "io\.tugra\.attempt=\$ATTEMPT" --label "io\.tugra\.target=\$VERSION" --label "io\.tugra\.services=tugra-updater,agent" /);
    expect(s).toContain("refreshhelper_run");
    expect(s).toMatch(/"\$SRC\/backups\/\.tugra-stack\.flock" 'c{64}' tugra-updater agent 2>&1\)"/);
    // the script neither locks nor mutates: the helper owns the lock and all changes
    expect(s).not.toMatch(/stacklock_|stackcheck_|--apply-host-files|compose (pull|down|stop|rm|kill|restart|up)|docker (stop|kill)/);
    expect(s).not.toMatch(/postgres|redis|hub-api/);
    const onlyAgent = buildRefreshScript({ ...basePlan, refreshUpdater: false });
    expect(onlyAgent).toMatch(/--label "io\.tugra\.services=agent" /);
    expect(onlyAgent).toMatch(/ 'c{64}' agent 2>&1\)"/);
  });

  it("never force-removes a container it does not own: only docker's label-filtered prune, and only the helper it just created on a failed start", () => {
    const s = buildRefreshScript(basePlan);
    const rms = s.split("\n").filter((l) => /docker (rm|container prune)/.test(l));
    expect(rms).toHaveLength(1);
    expect(rms[0]).toMatch(/container prune.*io\.tugra\.refresh=1.*io\.tugra\.project=\$P.*until=24h/);
    expect(s).toContain("--filter status=running");
    expect(s).toContain("error=refresh-running");
  });

  it("waits for the helper's own `verified` (it holds the lock and the install is consistent) or its exit before it reports scheduled", () => {
    const s = buildRefreshScript(basePlan);
    expect(s.indexOf("docker run -d --name")).toBeLessThan(s.indexOf("TUGRA_HELPER verified"));
    expect(s.indexOf("TUGRA_HELPER verified")).toBeLessThan(s.indexOf("TUGRA_STEP scheduled="));
    expect(s).toContain("error=lock-busy");
    expect(s).toContain("error=stack-mismatch:");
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
    // docker: logs everything; ps -aq prints a container id (unless SHIM_NO_UPDATER); the helper's state and log come from env.
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/bash
echo "docker $*" >> "$SHIM_LOG"
case "$1" in
  ps) case "$*" in *label=io.tugra.refresh*) [ -n "$SHIM_HELPER_RUNNING" ] && echo helper1; exit 0 ;; esac
      case "$*" in *service=agent*) echo "agentcid tugra-agent-1"; exit 0 ;; esac; [ -n "$SHIM_NO_UPDATER" ] || echo "cid1 tugra-updater"; exit 0 ;;
  inspect) case "$*" in *working_dir*) echo "\${SHIM_AGENT_WD-/srv/tugra/deploy}"; exit 0 ;; *State.Status*) echo "\${SHIM_HELPER_STATE:-running}"; exit 0 ;; esac; echo "\${SHIM_SRC-/srv/tugra}"; exit 0 ;;
  pull) [ -n "$SHIM_PULL_FAIL" ] && { echo "\${SHIM_PULL_OUT:-pull failed}" >&2; exit 1; }; exit 0 ;;
  image) case "$*" in *"{{.Id}}"*) echo "sha256:imgid"; exit 0 ;; *) echo "\${SHIM_LABEL:-0.1.0-beta.20}"; exit 0 ;; esac ;;
  container) exit 0 ;;
  logs) printf '%b' "\${SHIM_HELPER_LOGS-TUGRA_HELPER locked\\\\nTUGRA_HELPER verified\\\\n}"; exit 0 ;;
  run) [ -n "$SHIM_HELPER_FAIL" ] && { echo "\${SHIM_HELPER_OUT:-boom}" >&2; exit 1; }; echo "${CID64}"; exit 0 ;;
esac
exit 0
`,
    );
    chmodSync(join(bin, "docker"), 0o755);
    const exec = (plan: RefreshPlan, env: Record<string, string> = {}) => {
      const log = join(dir, `log-${Math.random().toString(36).slice(2)}`);
      writeFileSync(log, "");
      const r = spawnSync(BASH, ["-c", buildRefreshScript(plan)], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, SHIM_LOG: log, TUGRA_REFRESH_WAIT: "3", ...env } as NodeJS.ProcessEnv });
      return { r, calls: readFileSync(log, "utf8").split("\n").filter(Boolean), res: parseRefreshOutput(r.status ?? -1, r.stdout) };
    };
    const helperRun = (calls: string[]) => calls.find((c) => c.startsWith("docker run -d --name")) as string;

    it("happy path: pulls by digest, tags, starts the labelled helper with the exact services, reports scheduled once the helper says `verified`", () => {
      const { calls, res } = exec(basePlan);
      expect(res).toEqual({ ok: true, scheduled: ["tugra-updater", "agent"], hostFiles: null, error: null, detail: null, hostFilesDetail: null, container: CID64 });
      expect(calls).toContain(`docker pull ghcr.io/simeraycom/tugra-updater@sha256:${U}`);
      expect(calls).toContain(`docker pull ghcr.io/simeraycom/tugra-agent@sha256:${A}`);
      expect(calls).toContain("docker tag sha256:imgid ghcr.io/simeraycom/tugra-updater:0.1.0-beta.20");
      expect(calls).toContain("docker tag sha256:imgid ghcr.io/simeraycom/tugra-agent:0.1.0-beta.20");
      const helper = helperRun(calls);
      expect(helper).toContain(`--name tugra-updater-refresh-${ATT}`);
      expect(helper).toContain(`--label io.tugra.attempt=${ATT}`);
      expect(helper).toContain("--label io.tugra.project=tugra");
      expect(helper).toContain("--label io.tugra.target=0.1.0-beta.20");
      expect(helper).toContain("--label io.tugra.services=tugra-updater,agent");
      expect(helper).toContain("-v /srv/tugra:/srv/tugra");
      expect(helper).toContain(`_ /srv/tugra tugra 0.1.0-beta.20 /srv/tugra/backups/.tugra-stack.flock ${H} tugra-updater agent`);
      expect(calls.some((c) => /docker compose|docker (stop|restart|kill)|docker rm/.test(c))).toBe(false);
    });

    it("a helper that exits `lock-busy` (an update or another refresh holds the host) is reported as that - nothing was changed", () => {
      const { res } = exec(basePlan, { SHIM_HELPER_STATE: "exited", SHIM_HELPER_LOGS: "TUGRA_HELPER error=lock-busy\n" });
      expect(res).toMatchObject({ ok: false, error: "lock-busy" });
      expect(reasonOfRefresh(res)).toBe("lock_busy");
    });

    it("a helper that finds the install inconsistent (.env, compose project, images, live hub) is reported as stack-mismatch:<what>", () => {
      for (const what of ["env", "project", "compose", "images", "hub"]) {
        const { res } = exec(basePlan, { SHIM_HELPER_STATE: "exited", SHIM_HELPER_LOGS: `TUGRA_HELPER locked\nTUGRA_HELPER error=stack-mismatch:${what}\n` });
        expect(res).toMatchObject({ ok: false, error: `stack-mismatch:${what}` });
        expect(reasonOfRefresh(res)).toBe("stack_mismatch");
      }
    });

    it("a helper that never says `verified` is a failure after the bounded wait, not an eternal hang", () => {
      const { res } = exec(basePlan, { SHIM_HELPER_LOGS: "", TUGRA_REFRESH_WAIT: "2" });
      expect(res).toMatchObject({ ok: false, error: "helper-start" });
    });

    it("a still-running helper of this project blocks a new refresh before anything is started (and is never touched)", () => {
      const { calls, res } = exec(basePlan, { SHIM_HELPER_RUNNING: "1" });
      expect(res).toMatchObject({ ok: false, error: "refresh-running" });
      expect(calls.some((c) => c.startsWith("docker run") || /docker rm/.test(c))).toBe(false);
    });

    it("a pulled image whose version label is another release aborts BEFORE anything is started", () => {
      const { calls, res, r } = exec(basePlan, { SHIM_LABEL: "0.1.0-beta.18" });
      expect(res.ok).toBe(false);
      expect(res.error).toBe("version-mismatch");
      expect(r.stdout).not.toMatch(/0\.1\.0-beta\.18|ghcr\.io/); // the label text never leaves the script
      expect(calls.some((c) => c.startsWith("docker run"))).toBe(false);
      expect(calls.some((c) => c.startsWith("docker tag "))).toBe(false);
    });

    it("a failed pull aborts with nothing changed and says WHY as a fixed class, never raw text", () => {
      const { calls, res, r } = exec(basePlan, { SHIM_PULL_FAIL: "1", SHIM_PULL_OUT: "write /var/lib/docker/x: no space left on device" });
      expect(res).toMatchObject({ ok: false, error: "pull-updater", detail: "no space left on the disk" });
      expect(r.stdout).not.toContain("/var/lib/docker");
      expect(calls.some((c) => c.startsWith("docker run"))).toBe(false);
    });

    it("pull output with credentials leaves NOTHING behind: only `diag=<class>` is printed", () => {
      const { r, res } = exec(basePlan, { SHIM_PULL_FAIL: "1", SHIM_PULL_OUT: "Error: https://deploy:hunter2-s3cret@ghcr.io/v2/x PASSWORD=topsecret123 password: tiny `id` $(id)" });
      expect(r.stdout).toContain("TUGRA_STEP diag=unknown");
      expect(r.stdout + JSON.stringify(res)).not.toMatch(/hunter2|topsecret123|tiny|ghcr\.io\/v2/);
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
      expect(res).toMatchObject({ ok: true, scheduled: ["agent"], error: null });
      expect(calls).toContain(`docker pull ghcr.io/simeraycom/tugra-updater@sha256:${U}`);
      expect(calls).toContain(`docker pull ghcr.io/simeraycom/tugra-agent@sha256:${A}`);
      const helper = helperRun(calls);
      expect(helper).toContain("-v /opt/stack:/opt/stack");
      expect(helper).toContain("--label io.tugra.services=agent");
      expect(helper).toMatch(/\/opt\/stack\/backups\/\.tugra-stack\.flock\s+agent$/);
      expect(exec(plan, { SHIM_NO_UPDATER: "1", SHIM_AGENT_WD: "/opt/stack/elsewhere" }).res).toMatchObject({ ok: false, error: "no-checkout-path" });
    });

    it("a helper that cannot be started is a failure (nothing was recreated), with a class", () => {
      const r = exec(basePlan, { SHIM_HELPER_FAIL: "1", SHIM_HELPER_OUT: "docker: Error response from daemon: Conflict. The container name is already in use" });
      expect(r.res).toMatchObject({ ok: false, error: "helper-start", detail: "a container name or resource conflict" });
    });
  });
});

describe("parseRefreshOutput", () => {
  it("success needs exit 0 AND a scheduled line", () => {
    expect(parseRefreshOutput(0, "TUGRA_STEP scheduled=agent\n").ok).toBe(true);
    expect(parseRefreshOutput(0, "").ok).toBe(false);
    expect(parseRefreshOutput(4, "TUGRA_STEP error=pull-agent\n")).toMatchObject({ ok: false, error: "pull-agent" });
  });
  it("only known services are ever scheduled", () => {
    expect(parseRefreshOutput(0, "TUGRA_STEP scheduled=agent,postgres\n").scheduled).toEqual(["agent"]);
  });
});
