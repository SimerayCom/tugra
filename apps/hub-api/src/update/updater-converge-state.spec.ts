import {
  BACKOFF_MS,
  MAX_ATTEMPTS,
  RUNNING_STALE_MS,
  VERIFY_AFTER_MS,
  VERIFY_WINDOW_MS,
  confirmTargets,
  failAttempt,
  freshRecord,
  helperFailure,
  markRestarting,
  planConverge,
  redactDiagnostic,
  type ConvergeRecord,
  type PlanInput,
} from "./updater-converge-state";

const OWN = "0.1.0-beta.89";
const T = Date.parse("2026-12-08T10:00:00Z");
const input = (o: Partial<PlanInput> = {}): PlanInput => ({ own: OWN, status: "behind", record: null, helper: null, now: T, manual: false, ...o });
const restarting = (ageMs: number): ConvergeRecord => markRestarting(freshRecord(OWN, T - ageMs - 5000, false), T - ageMs, null);

describe("planConverge (when does the hub refresh the update helper)", () => {
  it("nothing lags: nothing to do and the record is dropped", () => {
    expect(planConverge(input({ status: "current", record: restarting(1000) }))).toEqual({ action: "none", record: null });
  });

  it("a helper one release behind with no record yet: attempt now", () => {
    const p = planConverge(input());
    expect(p.action).toBe("attempt");
    expect(p.record).toMatchObject({ target: OWN, attempts: 0, phase: "running" });
  });

  it("a scheduled refresh is not a success: inside the verify window it waits, after it a probe that still sees the old helper counts it FAILED", () => {
    expect(planConverge(input({ record: restarting(VERIFY_AFTER_MS - 1) }))).toMatchObject({ action: "wait", why: "verifying" });
    const p = planConverge(input({ record: restarting(VERIFY_AFTER_MS + 1) }));
    expect(p).toMatchObject({ action: "wait", why: "backoff" });
    expect(p.record).toMatchObject({ phase: "failed", attempts: 1, reason: "recreate_not_applied" });
    expect(Date.parse(p.record!.nextAttemptAt as string)).toBe(T + BACKOFF_MS[0]);
  });

  it("a helper that is still running is waited for, but only until the verify window ends", () => {
    const busy = { id: "a".repeat(12), attempt: "att", status: "running", exitCode: null, code: null, log: "" };
    expect(planConverge(input({ record: restarting(VERIFY_WINDOW_MS - 1000), helper: busy }))).toMatchObject({ action: "wait", why: "verifying" });
    expect(planConverge(input({ record: restarting(VERIFY_WINDOW_MS + 1000), helper: busy })).record).toMatchObject({ phase: "failed", attempts: 1 });
  });

  it("the failure carries what the helper left behind", () => {
    const failed = planConverge(input({ record: restarting(VERIFY_AFTER_MS + 1), helper: { id: "a".repeat(12), attempt: "att", status: "exited", exitCode: 1, code: null, log: "a container name or resource conflict" } }));
    expect(failed.record).toMatchObject({ reason: "helper_failed", detail: "a container name or resource conflict" });
    expect(helperFailure(null)).toEqual({ reason: "recreate_not_applied", detail: null });
    expect(helperFailure({ id: null, attempt: null, status: "exited", exitCode: 0, code: null, log: "pruned" })).toEqual({ reason: "recreate_not_applied", detail: "pruned" });
  });

  it("retries after each backoff and gives up after MAX_ATTEMPTS", () => {
    let rec: ConvergeRecord = freshRecord(OWN, T, false);
    let now = T;
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      rec = failAttempt(rec, now, "pull_failed", "x");
      expect(rec).toMatchObject({ attempts: n, phase: "failed" });
      expect(planConverge(input({ record: rec, now: now + BACKOFF_MS[n - 1] - 1 }))).toMatchObject({ action: "wait", why: "backoff" });
      now += BACKOFF_MS[n - 1];
      const p = planConverge(input({ record: rec, now }));
      expect(p.action).toBe("attempt");
      rec = p.record!;
    }
    rec = failAttempt(rec, now, "pull_failed", "x");
    expect(rec).toMatchObject({ attempts: MAX_ATTEMPTS, phase: "gave_up", nextAttemptAt: null });
    expect(planConverge(input({ record: rec, now: now + 30 * 24 * 3600_000 }))).toMatchObject({ action: "wait", why: "gave-up" });
  });

  it("a manual refresh always runs, starts afresh and is one run only", () => {
    const given = failAttempt({ ...freshRecord(OWN, T, false), attempts: MAX_ATTEMPTS - 1 }, T, "pull_failed", null);
    expect(given.phase).toBe("gave_up");
    const p = planConverge(input({ record: given, manual: true }));
    expect(p.action).toBe("attempt");
    expect(p.record).toMatchObject({ attempts: 0, manual: true, phase: "running" });
    expect(failAttempt(p.record!, T, "pull_failed", null)).toMatchObject({ attempts: 1, manual: false, phase: "failed" });
  });

  it("a record for another release is ignored", () => {
    const old = failAttempt({ ...freshRecord("0.1.0-beta.88", T, false), attempts: MAX_ATTEMPTS - 1 }, T, "pull_failed", null);
    expect(planConverge(input({ record: old })).action).toBe("attempt");
  });

  it("a run that never reported back (the hub died) is judged by the clock", () => {
    const running = { ...freshRecord(OWN, T - 1000, false), phase: "running" as const, startedAt: new Date(T - 1000).toISOString() };
    expect(planConverge(input({ record: running }))).toMatchObject({ action: "wait", why: "running" });
    const stale = { ...running, startedAt: new Date(T - RUNNING_STALE_MS - 1000).toISOString() };
    expect(planConverge(input({ record: stale })).record).toMatchObject({ phase: "failed", reason: "agent_error", attempts: 1 });
  });

  it("a blocked precondition is retried on every pass and costs no attempt", () => {
    const blocked = { ...freshRecord(OWN, T, false), phase: "blocked" as const, reason: "agent_offline" as const };
    const p = planConverge(input({ record: blocked }));
    expect(p.action).toBe("attempt");
    expect(p.record!.attempts).toBe(0);
  });
});

const older = (own: string, other: string | null) => !!other && other < own;

describe("confirmTargets (success needs a fresh look at every recreated service, running the intended release)", () => {
  const ok = { present: true, running: true, version: OWN };
  it("confirmed only when every target is present, running and on the release", () => {
    expect(confirmTargets(["tugra-updater", "agent"], { "tugra-updater": ok, agent: ok }, OWN, older)).toBe("confirmed");
    expect(confirmTargets(["tugra-updater"], { "tugra-updater": { ...ok, version: "0.1.0-beta.90" } }, OWN, older)).toBe("confirmed");
  });
  it("a stopped, absent or unreadable target is inconclusive, never success", () => {
    expect(confirmTargets(["tugra-updater"], { "tugra-updater": { ...ok, running: false } }, OWN, older)).toBe("inconclusive");
    expect(confirmTargets(["tugra-updater"], { "tugra-updater": { present: false, running: false, version: null } }, OWN, older)).toBe("inconclusive");
    expect(confirmTargets(["tugra-updater"], { "tugra-updater": { ...ok, version: null } }, OWN, older)).toBe("inconclusive");
    expect(confirmTargets(["agent"], { agent: null }, OWN, older)).toBe("inconclusive");
    expect(confirmTargets(["tugra-updater", "agent"], { "tugra-updater": ok, agent: { ...ok, running: false } }, OWN, older)).toBe("inconclusive");
  });
  it("an older release is behind even when it is stopped", () => {
    expect(confirmTargets(["tugra-updater"], { "tugra-updater": { ...ok, version: "0.1.0-beta.88" } }, OWN, older)).toBe("behind");
    expect(confirmTargets(["tugra-updater"], { "tugra-updater": { present: true, running: false, version: "0.1.0-beta.88" } }, OWN, older)).toBe("behind");
  });
});

describe("planConverge with an inconclusive observation", () => {
  it("while verifying it waits; past the window it is a failed attempt (not_running), never a success", () => {
    expect(planConverge(input({ status: "inconclusive", record: restarting(VERIFY_AFTER_MS + 1) }))).toMatchObject({ action: "wait", why: "verifying" });
    const p = planConverge(input({ status: "inconclusive", record: restarting(VERIFY_WINDOW_MS + 1000) }));
    expect(p.record).toMatchObject({ phase: "failed", attempts: 1, reason: "not_running" });
  });
  it("with no attempt being verified it changes nothing (an install that never had an updater stays as it is)", () => {
    expect(planConverge(input({ status: "inconclusive", record: null }))).toEqual({ action: "none", record: null });
  });
  it("a manual refresh still runs", () => {
    expect(planConverge(input({ status: "inconclusive", record: restarting(VERIFY_WINDOW_MS + 1000), manual: true })).action).toBe("attempt");
  });
});

describe("redactDiagnostic (nothing secret-shaped leaves the script's output)", () => {
  const SECRETS = ["hunter2-s3cret", "ghp_AbCdEf1234567890AbCdEf1234567890", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig", "c2VjcmV0LXRva2VuLXZhbHVlLXRoYXQtaXMtbG9uZw==", "0123456789abcdef0123456789abcdef01234567"];
  it("strips URL credentials, KEY=value pairs, bearer/basic tokens, authorization headers and long encoded runs", () => {
    const text = [
      "Error: pull access denied for https://deploy:hunter2-s3cret@ghcr.io/v2/simeraycom/tugra-updater",
      "env: POSTGRES_PASSWORD=hunter2-s3cret REGISTRY_TOKEN=ghp_AbCdEf1234567890AbCdEf1234567890",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
      "basic c2VjcmV0LXRva2VuLXZhbHVlLXRoYXQtaXMtbG9uZw==",
      "digest 0123456789abcdef0123456789abcdef01234567",
    ].join(" ");
    const out = redactDiagnostic(text);
    for (const secret of SECRETS) expect(out).not.toContain(secret);
    expect(out).toContain("://***@ghcr.io");
    expect(out).toContain("POSTGRES_PASSWORD=***");
    expect(out.length).toBeLessThanOrEqual(200);
  });
  it("what reaches a record is redacted too (failAttempt, blockAttempt, markRestarting)", () => {
    const leak = "failed https://u:pw-1234567@registry.example/x TOKEN=abcd1234";
    const base = freshRecord(OWN, T, false);
    for (const r of [failAttempt(base, T, "pull_failed", leak), markRestarting(base, T, leak)]) {
      expect(JSON.stringify(r)).not.toContain("pw-1234567");
      expect(JSON.stringify(r)).not.toContain("abcd1234");
    }
  });
  it("SHORT secrets and `key: value` / quoted values with spaces go too", () => {
    const cases: Array<[string, string[]]> = [
      ["login failed password: x1 for deploy", ["x1"]],
      ['PASSWORD="my short secret" and more', ["my short", "secret\"", "short secret"]],
      ["token = tiny then", ["tiny"]],
      ["DB_PASS='a b c' next", ["a b c"]],
      ["Authorization: Bearer abc123", ["abc123"]],
      ["docker login --password hunter2 -u me", ["hunter2"]],
      ["secret: tiny; api_key: k9", ["tiny", "k9"]],
      ["proxy-authorization: basic dXNlcjpw", ["dXNlcjpw"]],
    ];
    for (const [text, secrets] of cases) {
      const out = redactDiagnostic(text);
      for (const secret of secrets) expect(`${text} => ${out}`.slice(text.length + 4)).not.toContain(secret);
    }
    expect(redactDiagnostic("password: x1")).toContain("***");
  });

  it("keeps ordinary diagnostics readable", () => {
    expect(redactDiagnostic("no space left on device")).toBe("no space left on device");
  });
});
