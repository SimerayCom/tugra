import vm from "node:vm";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLab, type Lab } from "../backups/testing/db-lab";
import { FenceError, OtherDbFenceService, REDIS_PAUSE_MS, fenceCommand, fenceOk, parsePrev, type FenceState } from "./db-fence-other";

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

  it("no password, no hash and no row is on any command line or in any output", () => {
    const r = lab.run(fenceCommand("MYSQL", "src1", creds, "raise"));
    expect(r.stdout + r.stderr + lab.dockerCalls()).not.toContain("app-secret-pw");
    expect(lab.dockerCalls()).not.toContain("rootpw");
  });
});

describe("MongoDB fence (fsyncLock)", () => {
  function run(action: "raise" | "verify" | "release", s: { locked: boolean; failLock?: boolean; stuck?: boolean }) {
    const printed: string[] = [];
    let quit = false;
    const a = {
      auth: () => 1,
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
    expect(await svc.raise("d1")).toEqual({ engine: "MYSQL", on: true, prev: { ro: "0", sro: "0", ev: "ON" } });
    expect(sendCommand.mock.calls[0][0]).toBe("s1");
    expect(await make({ engine: "POSTGRES" }, []).svc.raise("d1")).toBeNull();
    expect(svcCovers(svc)).toBe(true);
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
