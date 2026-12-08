import vm from "node:vm";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLab, type Lab } from "../backups/testing/db-lab";
import { FenceError, OtherDbFenceService, REDIS_PAUSE_MS, fenceCommand, fenceOk, parseInstance, parsePrev, type FenceState } from "./db-fence-other";

/** The write fence of a move (rows 14 to 26): scripts run for real against fake and real clients, then the service. */
const creds = { username: "app", password: "app-secret-pw", database: "appdb" };

describe("MySQL / MariaDB fence scripts", () => {
  let lab: Lab;
  beforeEach(() => {
    lab = makeLab();
    lab.write("ro", "0\n");
    lab.write("sro", "0\n");
    lab.write("ev", "ON\n");
    lab.write("ids", "11\n12\n");
    lab.bin("mysql", `
q=""; prev=""; for a in "$@"; do [ "$prev" = -e ] && q="$a"; prev="$a"; done
echo "$q" >> "$LAB/queries.log"
case "$q" in
  "SELECT @@global.read_only, "*) printf '%s\\t%s\\n' "$(cat "$LAB/ro")" "$(cat "$LAB/ev")" ;;
  "SELECT @@global.super_read_only") [ -f "$LAB/no-sro" ] && { echo "ERROR 1193 (HY000): Unknown system variable" >&2; exit 1; }; cat "$LAB/sro" ;;
  "SELECT @@global.read_only") cat "$LAB/ro" ;;
  "SELECT @@global.event_scheduler") cat "$LAB/ev" ;;
  "SET GLOBAL read_only = "*) echo "\${q##* }" > "$LAB/ro" ;;
  "SET GLOBAL super_read_only = "*) echo "\${q##* }" > "$LAB/sro" ;;
  "SET GLOBAL event_scheduler = "*) echo "\${q##* }" > "$LAB/ev" ;;
  "SELECT id FROM information_schema.processlist"*) cat "$LAB/ids" ;;
  "KILL "*) [ -f "$LAB/stubborn" ] || : > "$LAB/ids"; echo "\${q#KILL }" >> "$LAB/killed" ;;
  "SELECT COUNT(*) FROM information_schema.processlist"*) if [ -s "$LAB/ids" ]; then echo 1; else echo 0; fi ;;
  "SELECT COUNT(*) FROM information_schema.innodb_trx") echo 0 ;;
  "SHOW GLOBAL STATUS LIKE 'Uptime'") printf 'Uptime\t%s\n' "$(cat "$LAB/uptime" 2>/dev/null || echo 100)" ;;
  "SELECT COUNT(*) FROM mysql.user"*) cat "$LAB/privileged" 2>/dev/null || echo 0 ;;
esac
exit 0`);
  });
  afterEach(() => lab.cleanup());
  const state = (over: Partial<FenceState> = {}): FenceState => ({ engine: "MYSQL", on: true, ...over });

  it("raises: remembers what it replaced, sets read_only and super_read_only, turns the event scheduler off, kills the other connections, verifies", () => {
    const r = lab.run(fenceCommand("MYSQL", "src1", creds, "raise"));
    expect(r.status).toBe(0);
    expect(fenceOk(r.stdout)).toBe(true);
    expect(parsePrev(r.stdout)).toEqual({ ro: "0", sro: "0", ev: "ON" });
    expect([lab.read("ro"), lab.read("sro"), lab.read("ev")].map((s) => s.trim())).toEqual(["1", "1", "OFF"]);
    expect(lab.read("killed").trim().split("\n")).toEqual(["11", "12"]);
    expect(lab.read("queries.log")).toContain("user NOT IN ('root', 'system user', 'event_scheduler')");
  });

  it("MariaDB (no super_read_only) is fenced by read_only alone", () => {
    lab.write("no-sro", "");
    const r = lab.run(fenceCommand("MARIADB", "src1", creds, "raise"));
    expect(fenceOk(r.stdout)).toBe(true);
    expect(parsePrev(r.stdout)?.sro).toBe("NA");
    expect(lab.read("queries.log")).not.toContain("SET GLOBAL super_read_only");
  });

  it("a second raise (a resume) does not read the values again: the first ones stay the ones to put back", () => {
    const r = lab.run(fenceCommand("MYSQL", "src1", creds, "raise", state({ prev: { ro: "0", sro: "0", ev: "ON" } })));
    expect(fenceOk(r.stdout)).toBe(true);
    expect(parsePrev(r.stdout)).toBeNull();
  });

  it("connections that will not die fail the fence with the code drain, and the fence is not reported up", () => {
    lab.write("stubborn", "");
    const r = lab.run(fenceCommand("MYSQL", "src1", creds, "raise").replaceAll("-lt 30", "-lt 2"));
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("TUGRA_FENCE_ERROR drain");
    expect(fenceOk(r.stdout)).toBe(false);
  });

  it("releases: puts back what was replaced, event scheduler included", () => {
    lab.run(fenceCommand("MYSQL", "src1", creds, "raise"));
    const r = lab.run(fenceCommand("MYSQL", "src1", creds, "release", state({ prev: { ro: "0", sro: "0", ev: "ON" } })));
    expect(fenceOk(r.stdout)).toBe(true);
    expect([lab.read("ro"), lab.read("sro"), lab.read("ev")].map((s) => s.trim())).toEqual(["0", "0", "ON"]);
  });

  it("r2 H2: a MariaDB account with SUPER writes through read_only, so the raise refuses before it changes anything", () => {
    lab.write("no-sro", "");
    lab.write("privileged", "1\n");
    const r = lab.run(fenceCommand("MARIADB", "src1", creds, "raise"));
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("TUGRA_FENCE_ERROR privileged");
    expect(lab.read("queries.log")).not.toContain("SET GLOBAL");
    expect(lab.read("ro").trim()).toBe("0");
    // the same read is made by prepare, which is what stops a move before anything is stored or changed
    const p = lab.run(fenceCommand("MARIADB", "src1", creds, "prepare"));
    expect(p.stdout).toContain("TUGRA_FENCE_ERROR privileged");
  });

  it("MySQL with super_read_only fences privileged accounts too, so it does not look for them", () => {
    lab.write("privileged", "1\n");
    const r = lab.run(fenceCommand("MYSQL", "src1", creds, "raise"));
    expect(fenceOk(r.stdout)).toBe(true);
    expect(lab.read("queries.log")).not.toContain("FROM mysql.user");
  });

  it("r2 H3: prepare reads what the fence will replace and changes nothing", () => {
    const r = lab.run(fenceCommand("MYSQL", "src1", creds, "prepare"));
    expect(fenceOk(r.stdout)).toBe(true);
    expect(parsePrev(r.stdout)).toEqual({ ro: "0", sro: "0", ev: "ON" });
    expect(lab.read("queries.log")).not.toContain("SET GLOBAL");
    expect(lab.read("queries.log")).not.toContain("KILL");
  });

  it("r2 H1: a raise names the instance it fenced; a check changes nothing and notices a restart or a lost fence", () => {
    const up = lab.run(fenceCommand("MYSQL", "src1", creds, "raise"));
    const inst = parseInstance(up.stdout)!;
    expect(inst).toMatch(/^\d{9,}$/);
    const st = state({ instance: inst, prev: { ro: "0", sro: "0", ev: "ON" } });
    lab.write("queries.log", "");
    expect(fenceOk(lab.run(fenceCommand("MYSQL", "src1", creds, "verify", st)).stdout)).toBe(true);
    expect(lab.read("queries.log")).not.toContain("SET GLOBAL"); // a check never re-raises what was lost
    // the server restarted: the uptime starts again, and read_only went back to its configured value
    lab.write("uptime", "3\n");
    lab.write("ro", "0\n");
    const gone = lab.run(fenceCommand("MYSQL", "src1", creds, "verify", st));
    expect(fenceOk(gone.stdout)).toBe(false);
    expect(gone.stdout).toContain("TUGRA_FENCE_ERROR restarted");
    // the same instance whose read_only was switched off by someone
    lab.write("uptime", "100\n");
    expect(lab.run(fenceCommand("MYSQL", "src1", creds, "verify", st)).stdout).toContain("TUGRA_FENCE_ERROR verify");
  });

  it("no password, no hash and no row is on any command line or in any output", () => {
    const r = lab.run(fenceCommand("MYSQL", "src1", creds, "raise"));
    expect(r.stdout + r.stderr + lab.dockerCalls()).not.toContain("app-secret-pw");
    expect(lab.dockerCalls()).not.toContain("rootpw");
  });
});

describe("MongoDB fence (fsyncLock)", () => {
  function run(action: "raise" | "verify" | "release", s: { locked: boolean; failLock?: boolean; stuck?: boolean; replSet?: boolean; members?: number }) {
    const printed: string[] = [];
    let quit = false;
    const a = {
      auth: () => 1,
      runCommand: () => (s.replSet ? { setName: "rs0", hosts: Array.from({ length: s.members ?? 0 }, (_, i) => `m${i}`) } : { ismaster: true }),
      adminCommand: (c: Record<string, unknown>) => {
        if (c.currentOp) return { fsyncLock: s.locked };
        if (c.fsync) { if (s.failLock) return { ok: 0 }; s.locked = true; return { ok: 1 }; }
        if (c.fsyncUnlock) { if (!s.stuck) s.locked = false; return { ok: 1 }; }
        return { ok: 0 };
      },
    };
    const cmd = fenceCommand("MONGO", "m1", { username: "root", password: "pw", database: "admin" }, action);
    const src = cmd.slice(cmd.lastIndexOf(" '") + 2, -1).replace(/'\\''/g, "'");
    vm.runInNewContext(`var a=db.getSiblingDB("admin");` + src.replace(/^.*?;try\{/s, ";try{"), { print: (x: string) => printed.push(x), quit: () => { quit = true; }, db: { getSiblingDB: () => a }, process: { env: {} }, Error });
    return { printed, quit, locked: s.locked };
  }

  it("locks, verifies that the lock is on, and unlocks until it is off; an unlock that does not take fails", () => {
    expect(run("raise", { locked: false })).toMatchObject({ printed: ["TUGRA_FENCE_OK"], locked: true });
    expect(run("verify", { locked: true }).printed).toEqual(["TUGRA_FENCE_OK"]);
    expect(run("verify", { locked: false }).printed).toEqual(["TUGRA_FENCE_ERROR verify"]);
    expect(run("release", { locked: true })).toMatchObject({ printed: ["TUGRA_FENCE_OK"], locked: false });
    const stuck = run("release", { locked: true, stuck: true });
    expect(stuck.printed).toEqual(["TUGRA_FENCE_ERROR verify"]);
    expect(stuck.quit).toBe(true);
    expect(run("raise", { locked: false, failLock: true }).printed).toEqual(["TUGRA_FENCE_ERROR lock"]);
  });

  it("r2 H2: a lock on one member of a replica set fences nothing (the others take the writes), so it is refused and nothing is locked", () => {
    const r = run("raise", { locked: false, replSet: true });
    expect(r.printed).toEqual(["TUGRA_FENCE_ERROR replset"]);
    expect(r.locked).toBe(false);
    expect(run("raise", { locked: false, replSet: true, members: 3 }).printed).toEqual(["TUGRA_FENCE_ERROR replset"]);
    // a one-member set has no other member to take the writes: it is fenced like a standalone
    expect(run("raise", { locked: false, replSet: true, members: 1 })).toMatchObject({ printed: ["TUGRA_FENCE_OK"], locked: true });
  });

  it("the password rides the environment", () => {
    expect(fenceCommand("MONGO", "m1", { username: "root", password: "mongo-secret-pw", database: "admin" }, "raise")).toMatch(/^TUGRA_DB_PW='mongo-secret-pw' docker exec -e TUGRA_DB_PW /);
  });
});

const haveRedis = spawnSync("redis-server", ["--version"]).status === 0;
(haveRedis ? describe : describe.skip)("Redis fence (CLIENT PAUSE WRITE) against a real server", () => {
  let proc: ChildProcess;
  let dir: string;
  const port = 36393;
  const cli = (...args: string[]) => spawnSync("redis-cli", ["-p", String(port), "-a", "pw", "--no-auth-warning", ...args], { encoding: "utf8", timeout: 4000 });
  const lab = makeLab();
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "redis-fence-"));
    mkdirSync(dir, { recursive: true });
    proc = spawn("redis-server", ["--port", String(port), "--dir", dir, "--requirepass", "pw", "--save", "", "--appendonly", "no"], { stdio: "ignore" });
    for (let i = 0; i < 50 && cli("PING").stdout.trim() !== "PONG"; i++) spawnSync("sleep", ["0.1"]);
    const real = spawnSync("sh", ["-c", "command -v redis-cli"], { encoding: "utf8" }).stdout.trim();
    lab.bin("redis-cli", `exec ${real} -p ${port} "$@"`);
  });
  afterAll(() => {
    proc.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
    lab.cleanup();
  });
  const rcreds = { username: "default", password: "pw", database: "0" };

  it("pauses writes (a write now waits), proves it with a probe that changes nothing, and lifts the pause", () => {
    const up = lab.run(fenceCommand("REDIS", "r1", rcreds, "raise"));
    expect(fenceOk(up.stdout)).toBe(true);
    // a real write from another client is held while the pause lasts; a read is not
    expect(cli("GET", "tugra:x").status).toBe(0);
    const blocked = spawnSync("redis-cli", ["-p", String(port), "-a", "pw", "--no-auth-warning", "SET", "tugra:fenced", "1"], { encoding: "utf8", timeout: 1500 });
    expect(blocked.status === null || blocked.error !== undefined).toBe(true); // timed out: it did not complete
    const down = lab.run(fenceCommand("REDIS", "r1", rcreds, "release"));
    expect(fenceOk(down.stdout)).toBe(true);
    expect(cli("SET", "tugra:free", "1").stdout.trim()).toBe("OK");
  });

  it("r2 H1: the instance (run_id) is named by the raise and checked by renew and verify; a check changes nothing", () => {
    const up = lab.run(fenceCommand("REDIS", "r1", rcreds, "raise"));
    const id = parseInstance(up.stdout);
    expect(id).toMatch(/^[0-9a-f]{40}$/);
    expect(fenceOk(lab.run(fenceCommand("REDIS", "r1", rcreds, "verify", { engine: "REDIS", on: true, instance: id! })).stdout)).toBe(true);
    // another instance (the server restarted and has a new run_id): neither a check nor a renewal passes, and a renewal does not pause the new one
    for (const action of ["verify", "renew"] as const) {
      const r = lab.run(fenceCommand("REDIS", "r1", rcreds, action, { engine: "REDIS", on: true, instance: "0".repeat(40) }));
      expect(fenceOk(r.stdout)).toBe(false);
      expect(r.stdout).toContain("TUGRA_FENCE_ERROR restarted");
    }
    lab.run(fenceCommand("REDIS", "r1", rcreds, "release"));
    // a check after the pause is gone says so (it does not pause again to make itself true)
    const gone = lab.run(fenceCommand("REDIS", "r1", rcreds, "verify", { engine: "REDIS", on: true, instance: id! }));
    expect(gone.stdout).toContain("TUGRA_FENCE_ERROR verify");
    expect(cli("SET", "tugra:free2", "1").stdout.trim()).toBe("OK");
  });

  it("the pause is a timer: a renewal keeps it, and the password is never an argument", () => {
    expect(fenceCommand("REDIS", "r1", rcreds, "renew")).toMatch(/^REDISCLI_AUTH='pw' docker exec -e REDISCLI_AUTH /);
    expect(fenceOk(lab.run(fenceCommand("REDIS", "r1", rcreds, "renew")).stdout)).toBe(true);
    lab.run(fenceCommand("REDIS", "r1", rcreds, "release"));
    expect(lab.dockerCalls()).not.toContain("REDISCLI_AUTH=pw");
    expect(REDIS_PAUSE_MS).toBeGreaterThan(60_000);
  });
});

describe("OtherDbFenceService", () => {
  function make(row: { engine: string } | null, replies: Array<{ exitCode: number; output: string } | Error>) {
    const prisma = { database: { findUnique: jest.fn(async () => (row ? { ...row, serverId: "s1", credentials: "enc" } : null)) } };
    const sendCommand = jest.fn(async (..._a: unknown[]) => {
      const r = replies.shift() ?? { exitCode: 0, output: "TUGRA_FENCE_OK\n" };
      if (r instanceof Error) throw r;
      return r;
    });
    const crypto = { decrypt: () => JSON.stringify(creds) };
    return { svc: new OtherDbFenceService(prisma as never, { sendCommand } as never, crypto as never), sendCommand };
  }

  it("raises on the database's own server and stores the values to put back; an engine it does not fence is null", async () => {
    const { svc, sendCommand } = make({ engine: "MYSQL" }, [{ exitCode: 0, output: "TUGRA_FENCE_PREV 0 0 ON\nTUGRA_FENCE_OK\n" }]);
    expect(await svc.raise("d1")).toEqual({ engine: "MYSQL", on: true, intent: true, prev: { ro: "0", sro: "0", ev: "ON" } });
    expect(sendCommand.mock.calls[0][0]).toBe("s1");
    expect(await make({ engine: "POSTGRES" }, []).svc.raise("d1")).toBeNull();
    expect(svcCovers(svc)).toBe(true);
  });

  it("r2 H3: prepare reads and stores the values first (intent, not on); the raise then keeps them; a refusal throws the code", async () => {
    const { svc, sendCommand } = make({ engine: "MYSQL" }, [{ exitCode: 0, output: "TUGRA_FENCE_PREV 1 0 OFF\nTUGRA_FENCE_OK\n" }, { exitCode: 0, output: "TUGRA_FENCE_RUN 1700000000\nTUGRA_FENCE_OK\n" }]);
    const prepared = (await svc.prepare("d1"))!;
    expect(prepared).toEqual({ engine: "MYSQL", on: false, intent: true, prev: { ro: "1", sro: "0", ev: "OFF" } });
    expect(sendCommand.mock.calls[0][1]).not.toContain("SET GLOBAL read_only = 1"); // the read only
    const raised = (await svc.raise("d1", prepared))!;
    expect(raised).toEqual({ engine: "MYSQL", on: true, intent: true, instance: "1700000000", prev: { ro: "1", sro: "0", ev: "OFF" } });
    expect(sendCommand.mock.calls[1][1]).toContain("tugra-fence '1' '0' 'OFF'"); // the stored values are passed, not read again
    await expect(make({ engine: "MARIADB" }, [{ exitCode: 1, output: "TUGRA_FENCE_ERROR privileged\n" }]).svc.prepare("d1")).rejects.toEqual(expect.objectContaining({ code: "privileged" }));
    expect(await make({ engine: "POSTGRES" }, []).svc.prepare("d1")).toBeNull();
  });

  it("r2 H3: an interrupted raise (intent only) is released, and the intent goes with it", async () => {
    const s: FenceState = { engine: "MYSQL", on: false, intent: true, prev: { ro: "0", sro: "0", ev: "ON" } };
    const { svc, sendCommand } = make({ engine: "MYSQL" }, []);
    expect(await svc.release("d1", s)).toBe(true);
    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(s.intent).toBe(false);
    expect(await svc.release("d1", s)).toBe(true);
    expect(sendCommand).toHaveBeenCalledTimes(1); // nothing left to release
  });

  it("r2 H1: a Redis raise counts its deadline from BEFORE the command went out", async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(1_000_000);
      const { svc, sendCommand } = make({ engine: "REDIS" }, []);
      sendCommand.mockImplementation(async () => {
        jest.setSystemTime(1_000_000 + 30_000); // the command took 30 s to be answered
        return { exitCode: 0, output: "TUGRA_FENCE_RUN abc\nTUGRA_FENCE_OK\n" };
      });
      const st = (await svc.raise("d1"))!;
      expect(st.renewedAt).toBe(1_000_000);
      expect(st.instance).toBe("abc");
    } finally {
      jest.useRealTimers();
    }
  });

  it("a fence that could not be raised throws the code, nothing else", async () => {
    const fail = () => make({ engine: "REDIS" }, [{ exitCode: 1, output: "TUGRA_FENCE_ERROR pause\n" }]).svc;
    await expect(fail().raise("d1")).rejects.toEqual(expect.objectContaining({ code: "pause" }));
    await expect(fail().raise("d1")).rejects.toBeInstanceOf(FenceError);
  });

  it("verifies on the server; a Redis pause that lapsed is broken whatever the server says", async () => {
    const { svc } = make({ engine: "REDIS" }, []);
    expect(await svc.verify("d1", { engine: "REDIS", on: true, renewedAt: Date.now() })).toBe(true);
    expect(await svc.verify("d1", { engine: "REDIS", on: true, renewedAt: Date.now() - REDIS_PAUSE_MS - 1000 })).toBe(false);
    expect(await svc.verify("d1", { engine: "REDIS", on: true, broken: true, renewedAt: Date.now() })).toBe(false);
    expect(await svc.verify("d1", { engine: "MYSQL", on: false })).toBe(false);
    expect(await make({ engine: "MYSQL" }, [{ exitCode: 1, output: "TUGRA_FENCE_ERROR verify" }]).svc.verify("d1", { engine: "MYSQL", on: true })).toBe(false);
  });

  it("r2 H1: renewals never overlap (the next is scheduled after the last one ended), and one sent after the earlier deadline breaks the fence", async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(10_000_000);
      const { svc, sendCommand } = make({ engine: "REDIS" }, []);
      const releases: Array<() => void> = [];
      sendCommand.mockImplementation(() => new Promise((res) => releases.push(() => res({ exitCode: 0, output: "TUGRA_FENCE_OK\n" }))));
      const s: FenceState = { engine: "REDIS", on: true, renewedAt: Date.now() };
      const broken = jest.fn();
      const stop = svc.keep("d1", s, broken, 1000);
      await jest.advanceTimersByTimeAsync(1000);
      expect(releases).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(10_000); // ten more intervals while the first renewal has no answer
      expect(sendCommand).toHaveBeenCalledTimes(1); // still the one: no second command is in flight
      releases[0]();
      await jest.advanceTimersByTimeAsync(0);
      expect(s.broken).toBeUndefined();
      expect(s.renewedAt).toBe(10_000_000 + 1000); // the moment it was SENT
      // the next renewal goes out later than the pause lasts: the old pause had ended, the fence is broken even though the answer is OK
      jest.setSystemTime(10_000_000 + 1000 + REDIS_PAUSE_MS + 5000);
      await jest.advanceTimersByTimeAsync(1000);
      releases[1]();
      await jest.advanceTimersByTimeAsync(0);
      expect(s.broken).toBe(true);
      expect(broken).toHaveBeenCalledTimes(1);
      stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it("r2 H1: a check that fails, or finds another instance, marks the state broken for good", async () => {
    const s: FenceState = { engine: "MYSQL", on: true, instance: "1" };
    expect(await make({ engine: "MYSQL" }, [{ exitCode: 1, output: "TUGRA_FENCE_ERROR restarted" }]).svc.verify("d1", s)).toBe(false);
    expect(s.broken).toBe(true);
    expect(await make({ engine: "MYSQL" }, []).svc.verify("d1", s)).toBe(false); // stays false: a lost fence is not found again by a later check
  });

  it("keeps a Redis pause alive, and a renewal that fails marks the fence broken and says so", async () => {
    jest.useFakeTimers();
    try {
      const { svc, sendCommand } = make({ engine: "REDIS" }, [{ exitCode: 0, output: "TUGRA_FENCE_OK" }, { exitCode: 1, output: "TUGRA_FENCE_ERROR pause" }]);
      const s: FenceState = { engine: "REDIS", on: true, renewedAt: Date.now() };
      const broken = jest.fn();
      const stop = svc.keep("d1", s, broken, 1000);
      await jest.advanceTimersByTimeAsync(1000);
      expect(s.broken).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1000);
      expect(s.broken).toBe(true);
      expect(broken).toHaveBeenCalledTimes(1);
      stop();
      expect(sendCommand).toHaveBeenCalledTimes(2);
      // engines that hold their fence in the server need no keeper
      expect(svc.keep("d1", { engine: "MYSQL", on: true }, broken, 1000)).toEqual(expect.any(Function));
    } finally {
      jest.useRealTimers();
    }
  });

  it("releases, and says whether the fence is certainly lifted", async () => {
    const s: FenceState = { engine: "MYSQL", on: true, prev: { ro: "0", sro: "0", ev: "ON" } };
    const ok = make({ engine: "MYSQL" }, []);
    expect(await ok.svc.release("d1", s)).toBe(true);
    expect(s.on).toBe(false);
    const bad = make({ engine: "MYSQL" }, [new Error("agent offline")]);
    expect(await bad.svc.release("d1", { engine: "MYSQL", on: true })).toBe(false);
  });
});
const svcCovers = (s: OtherDbFenceService) => s.covers("MONGO") && !s.covers("POSTGRES");
