import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { ApiError, type DeploymentFailureShape, type DeploymentShape } from "../client";
import { setProfile } from "../config";
import { exitCodeOf, followDeployment, formatFailure, isPassing, parseMinutes, type Clock } from "./deploy-wait";
import { register } from "./resources";

const dep = (status: DeploymentShape["status"], id = "d1"): DeploymentShape => ({ id, status });
/** A clock that moves five seconds per sleep. */
const clock = (): Clock => {
  let t = 0;
  return { now: () => t, sleep: async () => void (t += 5_000) };
};
const failure: DeploymentFailureShape = { code: "missing_env", certain: true, variable: "DATABASE_URL", excerpt: [{ line: 12, text: "DATABASE_URL is not set" }, { line: null, text: "exit 1" }], serving: "previous" };

describe("following a deploy", () => {
  it("only a live version is a success; cancelled and unfinished are neither passed nor failed", () => {
    expect((["SUCCESS", "FAILED", "CANCELLED", "QUEUED", "RUNNING"] as const).map((status) => exitCodeOf({ status }))).toEqual([0, 1, 2, 2, 2]);
  });

  it("asks until the deploy is over and tells each change once", async () => {
    const answers = [dep("QUEUED"), dep("RUNNING"), dep("RUNNING"), dep("SUCCESS")];
    const seen: string[] = [];
    const end = await followDeployment(async () => answers.shift()!, dep("QUEUED"), 60_000, (d) => seen.push(d.status), clock());
    expect(end.status).toBe("SUCCESS");
    expect(seen).toEqual(["QUEUED", "RUNNING", "SUCCESS"]);
    expect(answers).toEqual([]);
  });

  it("asks nothing when the deploy is already over", async () => {
    const get = jest.fn();
    expect((await followDeployment(get, dep("FAILED"), 60_000, () => undefined, clock())).status).toBe("FAILED");
    expect(get).not.toHaveBeenCalled();
  });

  it("stops when the time is up, with the last state it saw", async () => {
    const get = jest.fn(async () => dep("RUNNING"));
    expect((await followDeployment(get, dep("QUEUED"), 20_000, () => undefined, clock())).status).toBe("RUNNING");
    expect(get).toHaveBeenCalledTimes(4);
  });

  it("sits out a hub that restarts, but not one that stays away", async () => {
    let n = 0;
    const back = await followDeployment(async () => { if (++n < 10) throw new ApiError(n % 2 ? 0 : 502, "away"); return dep("SUCCESS"); }, dep("RUNNING"), 3_600_000, () => undefined, clock());
    expect(back.status).toBe("SUCCESS");
    const c = clock();
    await expect(followDeployment(async () => { throw new ApiError(0, "away"); }, dep("RUNNING"), 3_600_000, () => undefined, c)).rejects.toThrow("away");
    expect(c.now()).toBe(305_000);
  });

  it("an answer that will not change ends the wait at once", async () => {
    expect([0, 429, 500, 502, 503, 504].map((s) => isPassing(new ApiError(s, "")))).toEqual([true, true, true, true, true, true]);
    expect([401, 403, 404].map((s) => isPassing(new ApiError(s, "")))).toEqual([false, false, false]);
    const get = jest.fn(async () => { throw new ApiError(401, "revoked"); });
    await expect(followDeployment(get, dep("RUNNING"), 60_000, () => undefined, clock())).rejects.toThrow("revoked");
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("a failure names its cause, the lines and what runs now", () => {
    expect(formatFailure(failure)).toEqual(["why: missing_env (DATABASE_URL)", "  12: DATABASE_URL is not set", "  exit 1", "now: the previous version is still running"]);
    expect(formatFailure({ ...failure, code: null, variable: null, excerpt: [], serving: "unknown" })).toEqual(["why: not known, see the log"]);
    expect(formatFailure({ ...failure, certain: false })[0]).toBe("probably: missing_env (DATABASE_URL)");
  });

  it("refuses a timeout that is not a number of minutes", () => {
    expect(parseMinutes("0.5")).toBe(0.5);
    for (const v of ["0", "-1", "x", "", "1441"]) expect(() => parseMinutes(v)).toThrow("--timeout");
  });
});

describe("tugra apps deploy", () => {
  let dir: string;
  let out: string;
  let err: string;
  const origFetch = globalThis.fetch;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tugra-cli-"));
    process.env.XDG_CONFIG_HOME = dir;
    setProfile("default", { hub: "https://h", token: "tugra_pat_x" });
    out = err = "";
    jest.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
    jest.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.XDG_CONFIG_HOME;
    globalThis.fetch = origFetch;
    process.exitCode = undefined;
    jest.restoreAllMocks();
  });

  /** The deploy answers with a row that is already over, so no test waits. */
  function hub(row: DeploymentShape, list: { status: number; body: unknown } = { status: 200, body: [] }) {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string, init: { method: string; body?: string }) => {
      calls.push(`${init.method} ${url.replace("https://h/api/v1", "")}${init.method === "POST" ? ` ${init.body}` : ""}`);
      const [status, body] = init.method === "POST" ? [200, row] : url.endsWith("/failure") ? [200, failure] : [list.status, list.body];
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return calls;
  }
  const run = (...args: string[]) => {
    const p = new Command();
    register(p);
    return p.parseAsync(["node", "tugra", "apps", "deploy", "a1", ...args]);
  };

  it("without --wait it only starts the deploy, as before", async () => {
    const calls = hub(dep("QUEUED"));
    await run();
    expect(calls).toEqual(["POST /apps/a1/deploy {}"]);
    expect(out).toBe("deploy triggered for app a1\n");
    expect(process.exitCode).toBeUndefined();
  });

  it("with --wait a failed deploy ends with 1 and says why", async () => {
    const calls = hub(dep("FAILED"));
    await run("--wait");
    expect(calls).toEqual(["GET /apps/a1/deployments?slim=1", 'POST /apps/a1/deploy {"detach":true}', "GET /apps/a1/deployments/d1/failure"]);
    expect(out).toContain("d1  FAILED\nwhy: missing_env (DATABASE_URL)\n");
    expect(process.exitCode).toBe(1);
  });

  it("with --json only the result is printed", async () => {
    hub(dep("FAILED"));
    await run("--wait", "--json");
    expect(JSON.parse(out)).toEqual({ id: "d1", status: "FAILED", failure });
  });

  it("starts nothing with a token that could not follow the deploy", async () => {
    const calls = hub(dep("QUEUED"), { status: 403, body: { message: "missing scope" } });
    await expect(run("--wait")).rejects.toThrow(/nothing was deployed.*missing scope.*read:logs/);
    expect(calls).toEqual(["GET /apps/a1/deployments?slim=1"]);
  });
});
