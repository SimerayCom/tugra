import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildLaunchScript, buildLaunchTemplate, buildLauncherStatusScript, buildLauncherStopScript, launcherDir, MIGRATE_RUN_ROOT, parseLaunchOutput, parseLauncherStatus, parseMigratorResult } from "./migrator-launcher";
import { SourceHostFake, ctrId } from "../testing/source-host-fake";

const TOKEN = `tugra_mig_${"A".repeat(43)}`;
const RUN = "cmabc123def456";

describe("launcher input validation", () => {
  const base = { runId: RUN, attempt: 1, hubBase: "https://hub.example.com", token: TOKEN, flags: ["--arms", "all", "--dry-run"] };
  it("builds under the production root by default", () => {
    expect(launcherDir(RUN, 2)).toBe(`${MIGRATE_RUN_ROOT}/${RUN}-2`);
    expect(buildLaunchScript(base)).toContain(`D='${MIGRATE_RUN_ROOT}/${RUN}-1'`);
  });
  it("names the step in the directory, so DATA_SEED's attempt 1 and DATA_FINAL's attempt 1 are different runs", () => {
    expect(launcherDir(RUN, 1, MIGRATE_RUN_ROOT, "seed")).toBe(`${MIGRATE_RUN_ROOT}/${RUN}-seed-1`);
    expect(launcherDir(RUN, 1, MIGRATE_RUN_ROOT, "final")).toBe(`${MIGRATE_RUN_ROOT}/${RUN}-final-1`);
    expect(buildLaunchScript({ ...base, tag: "final" })).toContain(`D='${MIGRATE_RUN_ROOT}/${RUN}-final-1'`);
    expect(buildLauncherStatusScript(RUN, 2, undefined, "seed")).toContain(`${RUN}-seed-2`);
    expect(() => launcherDir(RUN, 1, MIGRATE_RUN_ROOT, "../x" as never)).toThrow();
  });
  it("refuses an unsafe hub base, token, flag, run id, attempt or root", () => {
    expect(() => buildLaunchScript({ ...base, hubBase: "https://x;rm -rf /" })).toThrow();
    expect(() => buildLaunchScript({ ...base, token: "tugra_mig_short" })).toThrow();
    expect(() => buildLaunchScript({ ...base, flags: ["--arms", "all; id"] })).toThrow();
    expect(() => buildLaunchScript({ ...base, flags: ["$(id)"] })).toThrow();
    expect(() => buildLaunchScript({ ...base, runId: "../../etc" })).toThrow();
    expect(() => buildLaunchScript({ ...base, attempt: -1 })).toThrow();
    expect(() => buildLaunchScript({ ...base, root: "/tmp/a b" })).toThrow();
    expect(() => buildLauncherStatusScript("x y", 1)).toThrow();
  });
  it("the token is written to a file exactly once and is on no command line of the script", () => {
    const s = buildLaunchScript(base);
    expect(s.split(TOKEN).length - 1).toBe(1);
    const line = s.split("\n").find((l) => l.includes(TOKEN))!;
    expect(line.startsWith("printf '%s' '")).toBe(true); // a builtin writing a 0600 file, not an exec
    expect(line).toContain('> "$D/tok"');
    expect(s).toContain("umask 077");
    expect(s).toContain("chmod 700");
    expect(s).not.toMatch(/(curl|docker|sh)\b[^\n]*tugra_mig_/);
    expect(s).not.toContain("--token");
  });
  it("never uses a destructive docker verb", () => {
    for (const s of [buildLaunchScript(base), buildLauncherStatusScript(RUN, 1), buildLauncherStopScript()]) {
      expect(s).not.toMatch(/docker\s+(rm|kill|prune|rmi|system|volume|network)\b/);
    }
    expect(buildLauncherStopScript()).toContain("docker stop");
  });
});

describe("parsers", () => {
  it("parses launch outcomes and treats anything unreadable as unknown", () => {
    expect(parseLaunchOutput("TUGRA_LAUNCH\tstarted\n")).toBe("started");
    expect(parseLaunchOutput("noise\nTUGRA_LAUNCH\talready\n")).toBe("already");
    expect(parseLaunchOutput("TUGRA_LAUNCH\tfetch-failed")).toBe("fetch-failed");
    expect(parseLaunchOutput("")).toBe("unknown");
    expect(parseLaunchOutput("TUGRA_LAUNCH\twhatever")).toBe("unknown");
  });
  it("parses the migrator result line down to safe fields", () => {
    const r = parseMigratorResult(
      JSON.stringify({
        tool: "tugra-migrate",
        exit: 1,
        code: "partial",
        counts: { restored: 2, failed: 1, "bad key!": 3, nan: "x" },
        items: [{ itemRef: "database:_:a", state: "failed", reason: "dest-dirty" }, { itemRef: "x", state: "<script>" }, { state: "ok" }],
        secret: "nope",
      }),
    );
    expect(r).toEqual({ exit: 1, code: "partial", counts: { restored: 2, failed: 1 }, items: [{ itemRef: "database:_:a", state: "failed", reason: "dest-dirty" }] });
    expect(parseMigratorResult("not json")).toBeNull();
    expect(parseMigratorResult(JSON.stringify({ tool: "other", exit: 0 }))).toBeNull();
    expect(parseMigratorResult(JSON.stringify({ tool: "tugra-migrate", exit: "0" }))).toBeNull();
  });
  it("status parsing never reports an unreadable answer as running", () => {
    expect(parseLauncherStatus("TUGRA_MIG\tnone\n")).toEqual({ state: "none" });
    expect(parseLauncherStatus("TUGRA_MIG\trunning\n")).toEqual({ state: "running" });
    expect(parseLauncherStatus("TUGRA_MIG\tdied\n")).toEqual({ state: "died" });
    expect(parseLauncherStatus("")).toEqual({ state: "died" });
    expect(parseLauncherStatus("garbage")).toEqual({ state: "died" });
    expect(parseLauncherStatus("TUGRA_MIG\tfinished\t0\nTUGRA_MIG_OUT\t{\"tool\":\"tugra-migrate\",\"exit\":0,\"code\":\"ok\"}\n")).toEqual({
      state: "finished",
      rc: 0,
      result: { exit: 0, code: "ok", counts: {}, items: [] },
    });
    expect(parseLauncherStatus("TUGRA_MIG\tfinished\t7\n")).toEqual({ state: "finished", rc: 7, result: null });
  });
});

describe("the launcher scripts executed against a fake source host", () => {
  let host: SourceHostFake;
  afterEach(() => host?.dispose());

  const waitFinished = async (root: string, attempt = 1) => {
    for (let i = 0; i < 100; i++) {
      const st = parseLauncherStatus((await host.run("srv", buildLauncherStatusScript(RUN, attempt, root), "migrate", 15_000)).output);
      if (st.state === "finished") return st;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("the fake migrator never finished");
  };

  it("launches detached, hands the token over by environment only, deletes the token file and records the result", async () => {
    host = new SourceHostFake({ containers: [] });
    const root = join(host.dir, "runs");
    const script = buildLaunchScript({ runId: RUN, attempt: 1, hubBase: "https://hub.example.com", token: TOKEN, flags: ["--arms", "all", "--resync", "--verify", "--verify-mode", "estimate"], root });
    const launched = await host.run("srv", script, "migrate", 15_000);
    expect(parseLaunchOutput(launched.output)).toBe("started");
    const fin = await waitFinished(root);
    expect(fin).toMatchObject({ state: "finished", rc: 0 });
    if (fin.state !== "finished") throw new Error("unreachable");
    expect(fin.result?.counts).toEqual({ restored: 2, failed: 0 });

    // what the (fake) migrator.sh saw: the flags as ARGS, the token ONLY in its environment
    const inv = host.file("migrator.invocation")!;
    expect(inv).toContain("ARGS: --hub https://hub.example.com --arms all --resync --verify --verify-mode estimate");
    expect(inv).toContain("TOKEN_IN_ENV: yes");
    expect(inv).not.toContain(TOKEN);
    // the token file is gone and nothing written to the run dir contains the token
    expect(host.file(`runs/${RUN}-1/tok`)).toBeNull();
    for (const f of ["flags", "hub", "run.sh", "out", "err", "rc", "started"]) expect(host.file(`runs/${RUN}-1/${f}`) ?? "").not.toContain(TOKEN);
    // it fetched the migrator from the hub that minted the token, and used no destructive docker verb
    expect(host.file("curl.log")).toContain("https://hub.example.com/install/migrator.sh");
    expect(host.forbiddenCalls()).toEqual([]);
  });

  it("is idempotent: a second launch for the same (run, attempt) starts nothing", async () => {
    host = new SourceHostFake({ containers: [] });
    const root = join(host.dir, "runs");
    const script = buildLaunchScript({ runId: RUN, attempt: 1, hubBase: "https://hub.example.com", token: TOKEN, flags: ["--arms", "all"], root });
    expect(parseLaunchOutput((await host.run("srv", script, "migrate", 15_000)).output)).toBe("started");
    expect(parseLaunchOutput((await host.run("srv", script, "migrate", 15_000)).output)).toBe("already");
    await waitFinished(root);
    expect(host.file("curl.log")!.trim().split("\n")).toHaveLength(1);
  });

  describe("two launches at once", () => {
    /** A host whose download of migrator.sh lasts until `release()`, and whose migrator runs until `finish()`. */
    const slowHost = () => {
      host = new SourceHostFake({ containers: [], migratorSh: `#!/bin/sh\necho run >> "$FAKE_HOST_DIR/migrators"\ni=0; while [ ! -e "$FAKE_HOST_DIR/go" ] && [ $i -lt 200 ]; do i=$((i+1)); /bin/sleep 0.05; done\n` });
      writeFileSync(
        join(host.dir, "curl"),
        `#!/bin/sh\necho "$4" >> "$FAKE_HOST_DIR/curl.log"\ni=0; while [ ! -e "$FAKE_HOST_DIR/release" ] && [ $i -lt 200 ]; do i=$((i+1)); /bin/sleep 0.05; done\n[ -f "$FAKE_HOST_DIR/curl.fail" ] && { rm "$FAKE_HOST_DIR/curl.fail"; exit 22; }\ncp "$FAKE_HOST_DIR/migrator.sh" "$6"\n`,
      );
      // a launch that waits for the lock says so, and looks again sooner than after its second
      writeFileSync(join(host.dir, "sleep"), '#!/bin/sh\n: > "$FAKE_HOST_DIR/waiting"\nexec /bin/sleep 0.2\n', { mode: 0o755 });
      return { root: join(host.dir, "runs"), release: () => writeFileSync(join(host.dir, "release"), ""), finish: () => writeFileSync(join(host.dir, "go"), "") };
    };
    const lines = (f: string) => (host.file(f) ?? "").split("\n").filter(Boolean).length;
    const until = async (what: string, ok: () => boolean) => {
      for (const end = Date.now() + 4_000; !ok(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    };
    const scriptOf = (kind: string, root: string) =>
      kind === "script"
        ? buildLaunchScript({ runId: RUN, attempt: 1, hubBase: "https://hub.example.com", token: TOKEN, flags: ["--dry-run"], root })
        : `L_TOKEN='${TOKEN}'\nL_HUB='https://hub.example.com'\nL_RELAUNCH='0'\nL_FLAGS='--dry-run'\n${buildLaunchTemplate({ runId: RUN, attempt: 1, root })}`;
    const launch = async (script: string) => parseLaunchOutput((await host.run("srv", script, "migrate", 15_000)).output);
    /** Both launches are under way before the download ends: the second one waits for the first, or (no lock) downloads too. */
    const both = async (script: string, release: () => void) => {
      const first = launch(script);
      await until("the first download", () => lines("curl.log") === 1);
      const second = launch(script);
      await until("the second launch", () => existsSync(join(host.dir, "waiting")) || lines("curl.log") === 2);
      release();
      return Promise.all([first, second]);
    };

    it.each(["script", "template"])("%s: a launch that comes while the first one downloads migrator.sh starts no second migrator", async (kind) => {
      const { root, release, finish } = slowHost();
      const answers = await both(scriptOf(kind, root), release); // both answered while the migrator still runs
      finish();
      await waitFinished(root);
      expect({ answers, migrators: lines("migrators"), downloads: lines("curl.log") }).toEqual({ answers: ["started", "already"], migrators: 1, downloads: 1 });
    });

    it("template: two relaunches of a failed run archive it once and start one migrator", async () => {
      const { root, release, finish } = slowHost();
      const dir = launcherDir(RUN, 1, root);
      await host.run("srv", `mkdir -p '${dir}'; : > '${dir}/started'; echo 6 > '${dir}/rc'`, "migrate", 15_000);
      expect(await both(scriptOf("template", root), release)).toEqual(["started", "already"]);
      finish();
      await waitFinished(root);
      expect(lines("migrators")).toBe(1);
      expect(readdirSync(root).filter((n) => n.includes(".prev-"))).toHaveLength(1);
    });

    it("the launch that waited starts the run itself when the first one's download failed", async () => {
      const { root, release, finish } = slowHost();
      writeFileSync(join(host.dir, "curl.fail"), "");
      expect(await both(scriptOf("script", root), release)).toEqual(["fetch-failed", "started"]);
      finish();
      await waitFinished(root);
      expect(lines("migrators")).toBe(1);
    });

    it("a launch that was killed during its download does not block the next one", async () => {
      const { root, release, finish } = slowHost();
      const killed = spawn("bash", ["-c", scriptOf("script", root)], { env: { PATH: `${host.dir}:${process.env.PATH}`, FAKE_HOST_DIR: host.dir }, stdio: "ignore" });
      const gone = new Promise((r) => killed.on("close", r));
      await until("the first download", () => lines("curl.log") === 1);
      killed.kill("SIGKILL"); // its curl lives on and must not keep the lock
      await gone;
      const next = launch(scriptOf("script", root));
      await until("the second download", () => lines("curl.log") === 2);
      release();
      expect(await next).toBe("started");
      finish();
      await waitFinished(root);
      expect(lines("migrators")).toBe(1);
    });

    it("a hub that hangs cannot keep the lock longer than another launch waits for it", () => {
      for (const kind of ["script", "template"]) {
        const text = scriptOf(kind, "/etc/tugra/migrate");
        expect(Number(/curl -fsSL --max-time (\d+) /.exec(text)?.[1])).toBeLessThan(Number(/\$w -gt (\d+) /.exec(text)?.[1]));
      }
    });

    it.each([
      ["busy", "sleep() { :; }; flock() { return 1; }"], // another launch holds the lock for as long as this one waits
      ["no-flock", 'command() { [ "$2" != flock ] && builtin command "$@"; }'],
    ])("without the lock it answers %s and starts nothing", async (answer, prelude) => {
      const { root } = slowHost();
      for (const kind of ["script", "template"]) expect(await launch(`${prelude}\n${scriptOf(kind, root)}`)).toBe(answer);
      expect(existsSync(launcherDir(RUN, 1, root))).toBe(false);
      expect(host.file("curl.log")).toBeNull();
    });
  });

  it("a hub that cannot be reached from the source host leaves no token behind", async () => {
    host = new SourceHostFake({ containers: [], curlFails: true });
    const root = join(host.dir, "runs");
    const script = buildLaunchScript({ runId: RUN, attempt: 1, hubBase: "https://hub.example.com", token: TOKEN, flags: ["--dry-run"], root });
    expect(parseLaunchOutput((await host.run("srv", script, "migrate", 15_000)).output)).toBe("fetch-failed");
    expect(host.file(`runs/${RUN}-1/tok`)).toBeNull();
    expect(parseLauncherStatus((await host.run("srv", buildLauncherStatusScript(RUN, 1, root), "migrate", 15_000)).output)).toEqual({ state: "none" });
  });

  it("reports a non-zero migrator exit with its result line", async () => {
    host = new SourceHostFake({
      containers: [],
      migratorSh: `#!/bin/sh\necho '{"tool":"tugra-migrate","exit":1,"code":"partial","counts":{"failed":1},"items":[{"itemRef":"database:_:db1","state":"failed","reason":"dest-dirty"}]}'\nexit 1\n`,
    });
    const root = join(host.dir, "runs");
    await host.run("srv", buildLaunchScript({ runId: RUN, attempt: 1, hubBase: "https://hub.example.com", token: TOKEN, flags: ["--arms", "all"], root }), "migrate", 15_000);
    const fin = await waitFinished(root);
    expect(fin).toMatchObject({ state: "finished", rc: 1 });
    if (fin.state === "finished") expect(fin.result?.items[0]).toEqual({ itemRef: "database:_:db1", state: "failed", reason: "dest-dirty" });
  });

  /**
   * Runs a launch and looks at it after EVERY command of its script, from the moment the run counts as started: a DEBUG trap
   * runs `look` there. The migrator holds until the launch is over, so the only answer that is right at every one of those looks is
   * "it is running".
   */
  const lookDuringLaunch = async (script: string, dir: string, look: string): Promise<{ launched: string; looks: string[] }> => {
    writeFileSync(join(host.dir, "look.sh"), look);
    const trap = `trap '[ -e "${dir}/started" ] && bash "$FAKE_HOST_DIR/look.sh" </dev/null >>"$FAKE_HOST_DIR/looks"' DEBUG\n`;
    const launched = (await host.run("srv", trap + script + `trap - DEBUG\n: > "$FAKE_HOST_DIR/go"\n`, "migrate", 15_000)).output;
    return { launched, looks: (host.file("looks") ?? "").trim().split("\n") };
  };
  const HELD_MIGRATOR = `#!/bin/sh\ni=0; while [ ! -e "$FAKE_HOST_DIR/go" ] && [ $i -lt 200 ]; do i=$((i+1)); sleep 0.05; done\necho '{"tool":"tugra-migrate","exit":0,"code":"ok"}'\n`;
  const templateWith = (root: string) =>
    `L_TOKEN='${TOKEN}'\nL_HUB='https://hub.example.com'\nL_RELAUNCH='0'\nL_FLAGS='--dry-run'\n${buildLaunchTemplate({ runId: RUN, attempt: 1, root })}`;

  it.each(["script", "template"])("launch %s: a status asked at any moment of the launch says running, never died", async (kind) => {
    host = new SourceHostFake({ containers: [], migratorSh: HELD_MIGRATOR });
    const root = join(host.dir, "runs");
    const script = kind === "template" ? templateWith(root) : buildLaunchScript({ runId: RUN, attempt: 1, hubBase: "https://hub.example.com", token: TOKEN, flags: ["--dry-run"], root });
    const { launched, looks } = await lookDuringLaunch(script, launcherDir(RUN, 1, root), buildLauncherStatusScript(RUN, 1, root));
    expect(parseLaunchOutput(launched)).toBe("started");
    expect([...new Set(looks)]).toEqual(["TUGRA_MIG\trunning"]);
    await waitFinished(root);
  });

  it("launch template: a second launch at any moment of the first one starts nothing", async () => {
    host = new SourceHostFake({ containers: [], migratorSh: HELD_MIGRATOR });
    const root = join(host.dir, "runs");
    // the second launch finds the first holding the launch lock: it says busy at once (its wait for the lock is stubbed out) and starts nothing
    const { looks } = await lookDuringLaunch(templateWith(root), launcherDir(RUN, 1, root), `sleep() { :; }\n${templateWith(root)}`);
    expect([...new Set(looks)]).toEqual(["TUGRA_LAUNCH\tbusy"]);
    expect(host.file("curl.log")!.trim().split("\n")).toHaveLength(1);
    await waitFinished(root);
  });

  it("the runner does nothing until the run is marked as started, and its recorded pid is its own", async () => {
    host = new SourceHostFake({ containers: [] });
    const root = join(host.dir, "runs");
    const dir = launcherDir(RUN, 1, root);
    const [before] = buildLaunchScript({ runId: RUN, attempt: 1, hubBase: "https://hub.example.com", token: TOKEN, flags: ["--dry-run"], root }).split(': > "$D/started"');
    const r = await host.run("srv", `${before}ps -o command= -p "$(cat "$D/pid")"; sleep 1.5\n`, "migrate", 15_000);
    expect(r.output).toContain(`${dir}/run.sh`);
    expect(host.file("migrator.invocation")).toBeNull();
    writeFileSync(join(dir, "started"), "");
    await waitFinished(root);
    expect(host.file("migrator.invocation")).toContain("TOKEN_IN_ENV: yes");
  });

  it("a launch cut off before the run is marked as started leaves no token and never runs the migrator", async () => {
    host = new SourceHostFake({ containers: [] });
    const root = join(host.dir, "runs");
    writeFileSync(join(host.dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 }); // the runner's wait passes at once
    const [before] = buildLaunchScript({ runId: RUN, attempt: 1, hubBase: "https://hub.example.com", token: TOKEN, flags: ["--dry-run"], root }).split(': > "$D/started"');
    await host.run("srv", `${before}wait\n`, "migrate", 15_000);
    expect(host.file(`runs/${RUN}-1/tok`)).toBeNull();
    expect(host.file("migrator.invocation")).toBeNull();
    expect(parseLauncherStatus((await host.run("srv", buildLauncherStatusScript(RUN, 1, root), "migrate", 15_000)).output)).toEqual({ state: "none" });
    expect(host.file(`runs/${RUN}-1/hub`)).toBe("https://hub.example.com"); // the launch did get that far
  });

  it("the stop script stops only the migrator's own containers", async () => {
    host = new SourceHostFake({
      containers: [
        { id: ctrId("a"), name: "tugra-migrator-123", image: "agent", running: true },
        { id: ctrId("b"), name: "app-1", image: "web", running: true },
      ],
    });
    const res = await host.run("srv", buildLauncherStopScript(), "migrate", 15_000);
    expect(res.output).toContain("TUGRA_MIG\tstopped");
    expect(host.container(ctrId("a")).running).toBe(false);
    expect(host.container(ctrId("b")).running).toBe(true);
  });

  /**
   * A run whose migrator ends WHILE a script looks at it: the runner process is gone, and its result (the runner's last write)
   * appears between the script's first look and its last. The fake docker, which every script asks after the process, writes it.
   */
  const endsWhileLookedAt = (rc: string): { root: string; dir: string } => {
    host = new SourceHostFake({ containers: [] });
    const root = join(host.dir, "runs");
    const dir = join(root, `${RUN}-seed-1`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "started"), "");
    writeFileSync(join(dir, "pid"), String(spawnSync("sh", ["-c", "exit 0"]).pid)); // a process that has ended
    writeFileSync(join(host.dir, "docker"), `#!/bin/sh\necho '{"exit":${rc}}' > '${dir}/out'\necho ${rc} > '${dir}/rc'\n`);
    return { root, dir };
  };

  it("status: a migrator that ends while the script looks at it is finished, not died", async () => {
    const { root } = endsWhileLookedAt("0");
    const st = parseLauncherStatus((await host.run("srv", buildLauncherStatusScript(RUN, 1, root, "seed"), "migrate", 15_000)).output);
    expect(st).toMatchObject({ state: "finished", rc: 0 });
  });

  it("launch template: a clean run that ends while the script looks at it is not started a second time", async () => {
    const { root, dir } = endsWhileLookedAt("0");
    const prelude = `L_TOKEN='${TOKEN}'\nL_HUB='https://hub.example.com'\nL_RELAUNCH='0'\nL_FLAGS='--dry-run'\n`;
    const r = await host.run("srv", prelude + buildLaunchTemplate({ runId: RUN, attempt: 1, root, tag: "seed" }), "migrate", 15_000);
    expect(parseLaunchOutput(r.output)).toBe("already");
    expect(host.file("curl.log")).toBeNull();
    expect(readdirSync(root)).toEqual([`${RUN}-seed-1`]); // nothing was archived
    expect(existsSync(join(dir, "migrator.sh"))).toBe(false);
  });

  it("status: a recorded result is reported without asking docker (a hung daemon must not hide it)", async () => {
    const { root, dir } = endsWhileLookedAt("0");
    writeFileSync(join(dir, "rc"), "0\n");
    writeFileSync(join(host.dir, "docker"), `#!/bin/sh\n: > '${host.dir}/docker.asked'\n`);
    expect(parseLauncherStatus((await host.run("srv", buildLauncherStatusScript(RUN, 1, root, "seed"), "migrate", 15_000)).output)).toMatchObject({ state: "finished", rc: 0 });
    expect(existsSync(join(host.dir, "docker.asked"))).toBe(false);
  });

  it("status: a runner that is gone without a result is still died", async () => {
    const { root } = endsWhileLookedAt("0");
    writeFileSync(join(host.dir, "docker"), "#!/bin/sh\nexit 0\n");
    expect(parseLauncherStatus((await host.run("srv", buildLauncherStatusScript(RUN, 1, root, "seed"), "migrate", 15_000)).output)).toEqual({ state: "died" });
  });

  it("the result appears whole: the exit code is written aside and renamed, so no reader sees an empty one", () => {
    const script = buildLaunchScript({ runId: RUN, attempt: 1, hubBase: "https://hub.example.com", token: TOKEN, flags: [] });
    expect(script).toContain('echo $? >"$D/rc.tmp" && mv "$D/rc.tmp" "$D/rc"');
  });

  it("status: a live migrator container counts as running even when the runner process is gone", async () => {
    host = new SourceHostFake({ containers: [{ id: ctrId("a"), name: "tugra-migrator-9", image: "agent", running: true }] });
    const root = join(host.dir, "runs");
    await host.run("srv", `mkdir -p '${root}/${RUN}-1' && : > '${root}/${RUN}-1/started'`, "migrate", 15_000);
    expect(parseLauncherStatus((await host.run("srv", buildLauncherStatusScript(RUN, 1, root), "migrate", 15_000)).output)).toEqual({ state: "running" });
  });
});
