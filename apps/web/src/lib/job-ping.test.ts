import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { jobDraft, jobInput } from "../components/job-ping-fields";
import en from "../i18n/locales/en";
import { translate } from "../i18n/translate";
import { crontabLine, crontabTimes, curlSnippet, durationText, jobStatus, needsClockRoom, scheduleSentence, shellSnippet, splitSeconds, type JobSchedule } from "./job-ping";

const t = (k: string, v?: Record<string, string | number>) => translate(en as never, k, v);
const URL_ = "https://hub.example.com/webhooks/heartbeat/tok";
const state = (s: "waiting" | "up" | "late" | "down", failed = false, enabled = true) => jobStatus({ enabled, job: { state: s, failed } as never });

describe("a scheduled job's monitor", () => {
  it("names six states; a paused one says nothing about the job", () => {
    expect([state("waiting"), state("up"), state("late"), state("down"), state("down", true), state("down", true, false)]).toEqual(["waiting", "up", "late", "down", "failed", "paused"]);
    for (const s of ["waiting", "up", "late", "down", "failed", "paused"]) for (const k of ["status", "say"]) expect(t(`monitors.job.${k}_${s}`)).not.toContain("monitors.job");
  });

  it("says its schedule in words", () => {
    expect(splitSeconds(5400)).toEqual({ n: 90, unit: "minutes" });
    // the settings form gives back every number of seconds it was given (one set over the API need not be whole minutes)
    for (const sec of [60, 61, 90, 100, 3601, 86399, 86400]) expect(jobInput(jobDraft({ everySec: sec, cron: null, timezone: null, graceSec: sec }))).toEqual({ everySec: sec, graceSec: sec });
    expect([durationText(86400, t, true), durationText(86400, t)]).toEqual(["day", "1 day"]);
    expect(scheduleSentence({ everySec: 7200, cron: null, timezone: null, graceSec: 60 }, t)).toBe("Expects a ping every 2 hours. Alerts when one is more than 1 minute late.");
    expect(scheduleSentence({ everySec: null, cron: "0 3 * * *", timezone: "Europe/Istanbul", graceSec: 1800 }, t)).toBe("Expects a ping at 0 3 * * * (Europe/Istanbul). Alerts when one is more than 30 minutes late.");
  });

  it("suggests crontab times that match the interval", () => {
    const exact = (everySec: number) => crontabTimes({ everySec, cron: null });
    expect([300, 60, 3600, 21600, 86400, 7 * 86400].map(exact)).toEqual(["*/5 * * * *", "* * * * *", "0 * * * *", "0 */6 * * *", "0 3 * * *", "0 3 * * 0"].map((times) => ({ times, everySec: null })));
    expect(crontabTimes({ everySec: null, cron: "15 2 * * 1" })).toEqual({ times: "15 2 * * 1", everySec: null });
    // no crontab runs every 45 minutes, 5 hours or 2 days: the line runs the job more often, never less, and says so
    expect([45 * 60, 90 * 60, 5 * 3600, 2 * 86400].map(exact)).toEqual([
      { times: "*/30 * * * *", everySec: 1800 },
      { times: "0 * * * *", everySec: 3600 },
      { times: "0 */4 * * *", everySec: 14400 },
      { times: "0 3 * * *", everySec: 86400 },
    ]);
    expect(curlSnippet(URL_, t)).toContain(`${URL_}/fail`);
  });

  describe("the copied lines, run by a shell", () => {
    const dir = mkdtempSync(join(tmpdir(), "job-ping-"));
    const log = join(dir, "calls");
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "curl"), `#!/bin/sh\nfor a; do last=$a; done\nprintf '%s ' "$last" >> ${log}\ncase " $* " in *" @- "*) cat >> ${log} ;; esac\nexit \${CURL_EXIT:-0}\n`);
    chmodSync(join(dir, "curl"), 0o755);
    const run = (text: string, jobExit: number, curlExit = 0) => {
      writeFileSync(log, "");
      writeFileSync(join(dir, "job.sh"), `#!/bin/sh\necho out\necho err >&2\nexit ${jobExit}\n`);
      chmodSync(join(dir, "job.sh"), 0o755);
      let code = 0;
      try {
        execFileSync("sh", ["-c", text.replaceAll("/path/to/job.sh", join(dir, "job.sh"))], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CURL_EXIT: String(curlExit) }, stdio: "pipe" });
      } catch (e) {
        code = (e as { status: number }).status;
      }
      return { code, calls: readFileSync(log, "utf8").trim() };
    };
    const cronCommand = crontabLine(URL_, { everySec: 3600, cron: null }).replace("0 * * * * ", "");

    it("the crontab line reports a run or a failure, and never a failure because the ping itself did not get through", () => {
      expect(run(cronCommand, 0).calls).toBe(URL_);
      expect(run(cronCommand, 3).calls).toBe(`${URL_}/fail`);
      expect(run(cronCommand, 0, 22).calls).toBe(URL_);
      expect(cronCommand).not.toContain("%"); // cron reads a % as a line break
    });

    it("the script sends the output along and keeps the job's exit code", () => {
      expect(run(shellSnippet(URL_), 0)).toEqual({ code: 0, calls: `${URL_} out\nerr` });
      expect(run(shellSnippet(URL_), 3)).toEqual({ code: 3, calls: `${URL_}/fail out\nerr` });
    });
  });
});

it("an interval of days with less than an hour of room is told about daylight saving; a cron schedule follows the clocks itself", () => {
  const of = (o: Partial<JobSchedule>) => needsClockRoom({ everySec: 86400, cron: null, timezone: null, graceSec: 1800, ...o });
  expect([of({}), of({ graceSec: 3600 }), of({ everySec: 3600 }), of({ everySec: null, cron: "0 3 * * *" })]).toEqual([true, false, false, false]);
});
