import { MonitorStatus } from "@prisma/client";
import { nextState, uptimePercent, type MonitorState } from "./transition";

const opts = { retries: 1, resendEvery: 0, recoveryChecks: 1 }; // 1 = the original single-check recovery
const base = { status: MonitorStatus.PENDING, failCount: 0, downCount: 0, recoverCount: 0 };

describe("monitor transition", () => {
  it("goes UP on success and flags recovery as important", () => {
    const fromDown = nextState({ ...base, status: MonitorStatus.DOWN }, true, opts);
    expect(fromDown.status).toBe("UP");
    expect(fromDown.important).toBe(true);

    const fromUp = nextState({ ...base, status: MonitorStatus.UP }, true, opts);
    expect(fromUp.important).toBe(false);
  });

  it("stays PENDING until retries are exhausted, then DOWN (important once)", () => {
    const first = nextState({ ...base, status: MonitorStatus.UP }, false, opts);
    expect(first.status).toBe("PENDING");
    expect(first.important).toBe(false);

    const second = nextState(first, false, opts);
    expect(second.status).toBe("DOWN");
    expect(second.important).toBe(true);

    const third = nextState(second, false, opts);
    expect(third.status).toBe("DOWN");
    expect(third.important).toBe(false); // already down → no spam
  });

  it("re-notifies every resendEvery down beats", () => {
    let s = nextState({ ...base, status: MonitorStatus.UP }, false, { retries: 0, resendEvery: 2, recoveryChecks: 1 });
    expect(s.status).toBe("DOWN"); // retries 0 → down immediately
    expect(s.important).toBe(true);
    s = nextState(s, false, { retries: 0, resendEvery: 2, recoveryChecks: 1 });
    expect(s.important).toBe(true); // downCount 2 → resend
  });

  it("computes uptime percentage", () => {
    expect(uptimePercent(9, 10)).toBe(90);
    expect(uptimePercent(0, 0)).toBe(0);
  });
});

// ---- recovery hysteresis ----------------------------------------------------------------------------------

/** The state machine as it was before recovery hysteresis (DOWN -> UP on a single good check). Kept here as the
 *  oracle that proves the flapping sequences below used to produce extra notifications. */
function legacyNextState(
  prev: Omit<MonitorState, "recoverCount">,
  up: boolean,
  o: { retries: number; resendEvery: number },
): { status: MonitorStatus; failCount: number; downCount: number; important: boolean } {
  if (up) return { status: MonitorStatus.UP, failCount: 0, downCount: 0, important: prev.status === MonitorStatus.DOWN };
  const failCount = prev.failCount + 1;
  if (failCount > o.retries) {
    const downCount = prev.downCount + 1;
    let important = prev.status !== MonitorStatus.DOWN;
    if (!important && o.resendEvery > 0 && downCount % o.resendEvery === 0) important = true;
    return { status: MonitorStatus.DOWN, failCount, downCount, important };
  }
  return { status: MonitorStatus.PENDING, failCount, downCount: prev.downCount, important: false };
}

type Notice = "DOWN" | "UP";

/** Feeds a string of checks ("u" = good, "d" = failed) through a machine; returns the notifications it fires and
 *  the final status. Starts from a healthy UP monitor. */
function run(
  seq: string,
  step: (s: MonitorState, up: boolean) => { status: MonitorStatus; failCount: number; downCount: number; recoverCount?: number; important: boolean },
): { notices: Notice[]; statuses: MonitorStatus[]; final: MonitorStatus } {
  let s: MonitorState = { status: MonitorStatus.UP, failCount: 0, downCount: 0, recoverCount: 0 };
  const notices: Notice[] = [];
  const statuses: MonitorStatus[] = [];
  for (const c of seq) {
    const t = step(s, c === "u");
    if (t.important) notices.push(t.status === MonitorStatus.UP ? "UP" : "DOWN");
    statuses.push(t.status);
    s = { status: t.status, failCount: t.failCount, downCount: t.downCount, recoverCount: t.recoverCount ?? 0 };
  }
  return { notices, statuses, final: s.status };
}

const fresh = (retries: number, recoveryChecks: number) => (s: MonitorState, up: boolean) =>
  nextState(s, up, { retries, resendEvery: 0, recoveryChecks });
const legacy = (retries: number) => (s: MonitorState, up: boolean) =>
  legacyNextState(s, up, { retries, resendEvery: 0 });

describe("monitor transition — recovery hysteresis", () => {
  // retries 0 so a single failure is DOWN: easier to read the flapping sequences.
  const flapping: Array<{
    name: string;
    seq: string;
    recoveryChecks: number;
    notices: Notice[]; // new behaviour
    legacyNotices: Notice[]; // what the old code sent for the same checks
    final: MonitorStatus;
  }> = [
    {
      name: "UP -> DOWN -> UP -> DOWN (one lucky check) announces DOWN once, never a recovery",
      seq: "dud",
      recoveryChecks: 2,
      notices: ["DOWN"],
      legacyNotices: ["DOWN", "UP", "DOWN"],
      final: MonitorStatus.DOWN,
    },
    {
      name: "flapping every other check stays one outage with zero recovery notices",
      seq: "dudududud",
      recoveryChecks: 2,
      notices: ["DOWN"],
      legacyNotices: ["DOWN", "UP", "DOWN", "UP", "DOWN", "UP", "DOWN", "UP", "DOWN"],
      final: MonitorStatus.DOWN,
    },
    {
      name: "slow recovery (N=3): stays DOWN through two good checks, one recovery on the third",
      seq: "duuu",
      recoveryChecks: 3,
      notices: ["DOWN", "UP"],
      legacyNotices: ["DOWN", "UP"],
      final: MonitorStatus.UP,
    },
    {
      name: "N=3: a failure after two good checks restarts the count; later three good checks recover once",
      seq: "duudduuu",
      recoveryChecks: 3,
      notices: ["DOWN", "UP"],
      legacyNotices: ["DOWN", "UP", "DOWN", "UP"],
      final: MonitorStatus.UP,
    },
    {
      name: "recovery confirmed, then a fresh outage: a second DOWN and a second recovery, each exactly once",
      seq: "duuduu",
      recoveryChecks: 2,
      notices: ["DOWN", "UP", "DOWN", "UP"],
      legacyNotices: ["DOWN", "UP", "DOWN", "UP"],
      final: MonitorStatus.UP,
    },
    {
      name: "N=1 is the original behaviour: recovers on the first good check",
      seq: "dudu",
      recoveryChecks: 1,
      notices: ["DOWN", "UP", "DOWN", "UP"],
      legacyNotices: ["DOWN", "UP", "DOWN", "UP"],
      final: MonitorStatus.UP,
    },
  ];

  it.each(flapping)("$name", ({ seq, recoveryChecks, notices, legacyNotices, final }) => {
    const got = run(seq, fresh(0, recoveryChecks));
    expect(got.notices).toEqual(notices);
    expect(got.final).toBe(final);
    // The old code is the reference for "what used to be sent".
    expect(run(seq, legacy(0)).notices).toEqual(legacyNotices);
  });

  it("the old machine sent extra notifications on every flapping sequence that the new one suppresses", () => {
    const noisy = flapping.filter((f) => f.recoveryChecks > 1 && f.legacyNotices.length > f.notices.length);
    expect(noisy.length).toBeGreaterThanOrEqual(3);
    const extra = noisy.map((c) => run(c.seq, legacy(0)).notices.length - run(c.seq, fresh(0, c.recoveryChecks)).notices.length);
    expect(extra.every((n) => n > 0)).toBe(true);
  });

  it("stays DOWN (no new public state) while recovering, and keeps the failure counters", () => {
    const down = nextState({ status: MonitorStatus.UP, failCount: 0, downCount: 0, recoverCount: 0 }, false, { retries: 0, resendEvery: 0, recoveryChecks: 3 });
    const one = nextState(down, true, { retries: 0, resendEvery: 0, recoveryChecks: 3 });
    expect(one).toMatchObject({ status: "DOWN", important: false, recoverCount: 1, failCount: down.failCount, downCount: down.downCount });
    const two = nextState(one, true, { retries: 0, resendEvery: 0, recoveryChecks: 3 });
    expect(two).toMatchObject({ status: "DOWN", important: false, recoverCount: 2 });
    const three = nextState(two, true, { retries: 0, resendEvery: 0, recoveryChecks: 3 });
    expect(three).toMatchObject({ status: "UP", important: true, recoverCount: 0, failCount: 0, downCount: 0 });
  });

  it("with retries > 0 a failure in the middle of a recovery does not fall back to PENDING or re-announce DOWN", () => {
    // retries 2: UP -> d d d => DOWN (announced once); u (recovering); the next failures must be silent DOWNs,
    // not PENDING -> DOWN again.
    const got = run("dddudddd", fresh(2, 2));
    expect(got.notices).toEqual(["DOWN"]);
    expect(got.statuses.slice(3)).toEqual(["DOWN", "DOWN", "DOWN", "DOWN", "DOWN"]);
    // The old code recovered on the good check, so the retries ladder ran again and announced DOWN a second time.
    expect(run("dddudddd", legacy(2)).notices).toEqual(["DOWN", "UP", "DOWN"]);
  });

  it("a failure while DOWN stays DOWN even if retries was raised after the outage began", () => {
    const down = { status: MonitorStatus.DOWN, failCount: 2, downCount: 1, recoverCount: 1 };
    const t = nextState(down, false, { retries: 10, resendEvery: 0, recoveryChecks: 2 });
    expect(t).toMatchObject({ status: "DOWN", important: false, recoverCount: 0 });
  });

  it("resend beats keep working during a long outage with partial recoveries", () => {
    let s: MonitorState = { status: MonitorStatus.UP, failCount: 0, downCount: 0, recoverCount: 0 };
    const o = { retries: 0, resendEvery: 2, recoveryChecks: 2 };
    s = { ...nextState(s, false, o) }; // DOWN, downCount 1, announced
    s = { ...nextState(s, true, o) }; // recovering, no change in downCount
    expect(s.downCount).toBe(1);
    const t = nextState(s, false, o); // downCount 2 -> resend
    expect(t.important).toBe(true);
  });

  it("an UP or PENDING monitor is unaffected by recoveryChecks", () => {
    const o = { retries: 1, resendEvery: 0, recoveryChecks: 10 };
    expect(nextState({ ...base, status: MonitorStatus.UP }, true, o)).toMatchObject({ status: "UP", important: false });
    expect(nextState({ ...base, status: MonitorStatus.PENDING, failCount: 1 }, true, o)).toMatchObject({ status: "UP", important: false, failCount: 0 });
  });

  it("a good check with no new evidence (freshEvidence false) neither advances nor resets a recovery", () => {
    const down = { status: MonitorStatus.DOWN, failCount: 2, downCount: 2, recoverCount: 1 };
    const opts = { retries: 0, resendEvery: 0, recoveryChecks: 3 };
    expect(nextState(down, true, { ...opts, freshEvidence: false })).toEqual({ ...down, important: false });
    expect(nextState(down, true, { ...opts, freshEvidence: true })).toEqual({ ...down, recoverCount: 2, important: false });
    expect(nextState(down, true, opts).recoverCount).toBe(2); // default: every check is new evidence
    // an UP monitor stays UP whatever the evidence
    expect(nextState({ status: MonitorStatus.UP, failCount: 0, downCount: 0, recoverCount: 0 }, true, { ...opts, freshEvidence: false }).status).toBe(MonitorStatus.UP);
  });
});
