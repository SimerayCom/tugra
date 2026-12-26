import { EventEmitter } from "node:events";
import { KEEP_BYTES, jobPingBody, type JobOutput } from "./job-ping-body";
import { deadline, expectedAfterPing, jobState, keptOutput, mayHaveBeenMissed, nextExpected, type JobSchedule } from "./job-ping";
import { CreateMonitorSchema } from "./dto";
import { nextState } from "./transition";

const every = (everySec: number, graceSec = 300): JobSchedule => ({ everySec, cron: null, timezone: null, graceSec });
const cron = (expr: string, timezone = "UTC", graceSec = 300): JobSchedule => ({ everySec: null, cron: expr, timezone, graceSec });
const d = (iso: string) => new Date(iso);

describe("when the next ping is expected", () => {
  it("an interval counts from the ping, a cron expression from its own times", () => {
    expect(nextExpected(every(3600), d("2026-12-26T10:05:00Z"))).toEqual(d("2026-12-26T11:05:00Z"));
    expect(nextExpected(cron("0 3 * * *", "Europe/Istanbul"), d("2026-12-26T10:05:00Z"))).toEqual(d("2026-12-27T00:00:00Z"));
    expect(deadline(every(3600, 600), d("2026-12-26T11:05:00Z"))).toEqual(d("2026-12-26T11:15:00Z"));
  });

  it("a ping a moment before its time counts for that time", () => {
    const daily = cron("0 3 * * *");
    expect(expectedAfterPing(daily, d("2026-12-26T02:59:58Z"))).toEqual(d("2026-12-27T03:00:00Z"));
    expect(expectedAfterPing(daily, d("2026-12-26T03:20:00Z"))).toEqual(d("2026-12-27T03:00:00Z"));
    expect(expectedAfterPing(daily, d("2026-12-26T02:00:00Z"))).toEqual(d("2026-12-26T03:00:00Z"));
    const minutely = cron("* * * * *");
    expect(expectedAfterPing(minutely, d("2026-12-26T03:00:05Z"))).toEqual(d("2026-12-26T03:01:00Z"));
    expect(expectedAfterPing(minutely, d("2026-12-26T03:00:58Z"))).toEqual(d("2026-12-26T03:02:00Z"));
  });

  it("follows the clocks of its time zone over both daylight saving changes", () => {
    const berlin = cron("0 4 * * *", "Europe/Berlin");
    expect(nextExpected(berlin, d("2026-03-28T12:00:00Z"))).toEqual(d("2026-03-29T02:00:00Z")); // 04:00 is now UTC+2
    expect(nextExpected(berlin, d("2026-03-27T12:00:00Z"))).toEqual(d("2026-03-28T03:00:00Z"));
    expect(nextExpected(berlin, d("2026-10-24T12:00:00Z"))).toEqual(d("2026-10-25T03:00:00Z")); // and UTC+1 again
    // a time that does not exist that night (02:30) still has one expected ping that day, not none and not two
    const gap = cron("30 2 * * *", "Europe/Berlin");
    const first = nextExpected(gap, d("2026-03-28T12:00:00Z"));
    expect(first.getTime()).toBeGreaterThanOrEqual(d("2026-03-29T01:00:00Z").getTime());
    expect(first.getTime()).toBeLessThan(d("2026-03-29T02:00:00Z").getTime());
    expect(nextExpected(gap, first)).toEqual(d("2026-03-30T00:30:00Z"));
  });

  it("a job whose time the clocks skipped runs at once: that ping counts for the skipped time", () => {
    const gap = cron("30 2 * * *", "Europe/Berlin");
    expect(expectedAfterPing(gap, d("2026-03-29T01:00:20Z"))).toEqual(d("2026-03-30T00:30:00Z")); // 03:00:20, right after 01:59:59
    expect(expectedAfterPing(gap, d("2026-03-28T01:30:20Z"))).toEqual(d("2026-03-29T01:30:00Z")); // the night before is not it
    const hourly = cron("30 * * * *", "Europe/Berlin");
    expect(expectedAfterPing(hourly, d("2026-03-29T00:30:05Z"))).toEqual(d("2026-03-29T01:30:00Z"));
    expect(nextExpected(gap, d("2026-10-25T00:30:05Z"))).toEqual(d("2026-10-26T01:30:00Z")); // the hour that comes twice expects one ping
  });
});

describe("a time in which the hub was not listening", () => {
  const nightly = cron("0 3 * * *", "UTC", 1800);
  const due = d("2026-12-26T03:00:00Z");
  it("excuses a ping that may have come in it, and only that", () => {
    expect(mayHaveBeenMissed(nightly, due, d("2026-12-26T02:55:00Z"), d("2026-12-26T03:10:00Z"))).toBe(true);
    expect(mayHaveBeenMissed(nightly, due, d("2026-12-26T03:20:00Z"), d("2026-12-26T05:00:00Z"))).toBe(true);
    expect(mayHaveBeenMissed(nightly, due, d("2026-12-26T01:00:00Z"), d("2026-12-26T02:00:00Z"))).toBe(false); // over before the job ran
    expect(mayHaveBeenMissed(nightly, due, d("2026-12-26T03:31:00Z"), d("2026-12-26T04:00:00Z"))).toBe(false); // it was already too late
  });
  it("a cron job's ping may come a moment early", () => {
    expect(mayHaveBeenMissed(nightly, due, d("2026-12-26T02:55:00Z"), d("2026-12-26T02:59:00Z"))).toBe(true);
  });
  it("a restart excuses only the ping that was due right then, not a job that is already late", () => {
    expect(mayHaveBeenMissed(nightly, due, d("2026-12-26T02:59:40Z"), d("2026-12-26T03:00:20Z"), { lastPingAt: null })).toBe(true);
    expect(mayHaveBeenMissed(nightly, due, d("2026-12-26T03:10:00Z"), d("2026-12-26T03:10:30Z"), { lastPingAt: null })).toBe(false);
  });
  it("a restart also excuses the ping of a job that usually takes as long as that", () => {
    const tenMinutes = { lastPingAt: d("2026-12-25T03:10:05Z") };
    expect(mayHaveBeenMissed(nightly, due, d("2026-12-26T03:09:40Z"), d("2026-12-26T03:10:30Z"), tenMinutes)).toBe(true);
    expect(mayHaveBeenMissed(nightly, due, d("2026-12-26T03:20:00Z"), d("2026-12-26T03:20:50Z"), tenMinutes)).toBe(false); // well after its usual time
    expect(mayHaveBeenMissed(nightly, due, d("2026-12-26T03:09:40Z"), d("2026-12-26T03:10:30Z"), { lastPingAt: d("2026-12-25T09:10:00Z") })).toBe(false); // a run by hand
  });
  it("an interval job may ping a little early", () => {
    expect(mayHaveBeenMissed(every(3600, 300), due, d("2026-12-26T02:56:00Z"), d("2026-12-26T02:58:00Z"))).toBe(true);
    expect(mayHaveBeenMissed(every(3600, 300), due, d("2026-12-26T02:40:00Z"), d("2026-12-26T02:50:00Z"))).toBe(false);
  });
});

it("says waiting before the first ping, late inside the grace time and down after it", () => {
  const now = d("2026-12-26T10:00:00Z");
  expect(jobState("PENDING", null, now)).toBe("waiting");
  expect(jobState("UP", d("2026-12-26T10:01:00Z"), now)).toBe("up");
  expect(jobState("UP", d("2026-12-26T09:59:00Z"), now)).toBe("late");
  expect(jobState("DOWN", d("2026-12-26T10:01:00Z"), now)).toBe("down");
});

it("the previous version, which reads the row as a metric monitor without data, never calls it down", () => {
  let s = { status: "UP" as const, failCount: 0, downCount: 0, recoverCount: 0, important: false } as ReturnType<typeof nextState>;
  for (let i = 0; i < 50; i++) {
    s = nextState(s, false, { retries: 2_000_000_000, resendEvery: 0, recoveryChecks: 2 });
    expect(s).toMatchObject({ status: "PENDING", important: false });
  }
});

describe("the output that is kept", () => {
  it("masks first and keeps the end, in whole lines", () => {
    expect(keptOutput({ text: "ok\u0000\u001b[31m red\u001b[0m\r\nDB_PASSWORD=hunter2hunter2", cut: false })).toBe("ok red\nDB_PASSWORD=••••");
    const long = keptOutput({ text: Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n"), cut: false })!;
    expect(long.length).toBeLessThanOrEqual(2001);
    expect(long).toMatch(/^…line \d+\n[\s\S]*line 499$/);
    expect(keptOutput({ text: "  \n", cut: false })).toBeNull();
    expect(keptOutput(null)).toBeNull();
    expect(keptOutput({ text: "+ curl https://hub.example.com/webhooks/heartbeat/q8Zt_the-token", cut: false }, ["q8Zt_the-token"])).not.toContain("q8Zt_the-token");
    expect(keptOutput({ text: "at q8Zt\u001b(B_the-\u001b[38:5:1mtoken now", cut: false }, ["q8Zt_the-token"])).toBe("at •••• now");
  });
  it("drops the first line of a cut output: it can be the rest of a secret", () => {
    expect(keptOutput({ text: "ter2hunter2\ndone", cut: true })).toBe("done");
    expect(keptOutput({ text: "ter2hunter2", cut: true })).toBeNull();
  });
});

describe("the body of a ping", () => {
  const send = (method: string, url: string, chunks: string[]) =>
    new Promise<{ body?: JobOutput; headers: Record<string, string> }>((resolve) => {
      const req = Object.assign(new EventEmitter(), { method, url, headers: { "content-length": "1", "transfer-encoding": "chunked" } }) as never as EventEmitter & { body?: JobOutput; headers: Record<string, string> };
      jobPingBody(req as never, {} as never, () => resolve(req));
      for (const c of chunks) req.emit("data", Buffer.from(c));
      req.emit("end");
    });
  it("is read whatever its size, keeping only the end; other routes are left alone", async () => {
    const r = await send("POST", "/webhooks/heartbeat/x/fail", [...Array.from({ length: 300 }, () => "a".repeat(1000)), "the end"]);
    expect(r.headers).toEqual({}); // the parsers after it skip a request that announces no body
    expect(r.body!.cut).toBe(true);
    expect(r.body!.text).toHaveLength(KEEP_BYTES);
    expect(r.body!.text.endsWith("the end")).toBe(true);
    expect((await send("POST", "/webhooks/deploy/x", [])).body).toBeUndefined();
  });
});

describe("creating a job monitor", () => {
  const base = { name: "backup", type: "HEARTBEAT", teamId: "t" };
  const ok = (o: object) => CreateMonitorSchema.safeParse({ ...base, ...o }).success;
  it("needs an interval or a cron expression of five fields in a known time zone", () => {
    expect(ok({ everySec: 3600 })).toBe(true);
    expect(ok({ cron: "0 3 * * *", timezone: "Europe/Istanbul", graceSec: 1800 })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ everySec: 3600, cron: "0 3 * * *" })).toBe(false);
    expect(ok({ cron: "0 25 * * *" })).toBe(false);
    expect(ok({ cron: "*/5 * * * * *" })).toBe(false);
    expect(ok({ cron: "0 3 * * *", timezone: "Mars/Base" })).toBe(false);
    expect(ok({ everySec: 5 })).toBe(false);
  });
});
