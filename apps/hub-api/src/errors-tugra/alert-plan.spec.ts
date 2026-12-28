import { planOf, type Alert, type Setup } from "./alert-plan";

const MIN = 60_000;
const at = (min: number) => new Date(Date.UTC(2026, 11, 28, 10) + min * MIN);
const alert = (over: Partial<Alert> = {}): Alert => ({ reason: "new", announcedAt: null, ackedAt: null, told: [], heard: [], closing: null, ...over });
const setup = (over: Partial<Setup> = {}): Setup => ({ status: "open", enabled: true, alertOn: ["new", "returned", "rising"], escalations: [], ...over });
const told = alert({ announcedAt: at(0), told: ["a"] });
const steps = [{ channelId: "lead", afterMin: 10 }, { channelId: "boss", afterMin: 30 }];

describe("what is done about an alert", () => {
  it("is announced once", () => {
    expect(planOf(alert(), setup(), null, at(0))).toEqual({ do: "news" });
    expect(planOf(told, setup(), null, at(500))).toEqual({ do: "wait", nextAt: null });
  });

  it("goes further while nobody takes it, not to a channel that has heard, and no more when somebody does", () => {
    expect(planOf(told, setup({ escalations: steps }), null, at(5))).toEqual({ do: "wait", nextAt: at(10) });
    expect(planOf(told, setup({ escalations: steps }), null, at(10))).toEqual({ do: "further", to: ["lead"], nextAt: at(30) });
    expect(planOf({ ...told, told: ["lead"] }, setup({ escalations: steps }), null, at(10))).toEqual({ do: "wait", nextAt: at(30) });
    expect(planOf({ ...told, ackedAt: at(6) }, setup({ escalations: steps }), null, at(10))).toEqual({ do: "wait", nextAt: null });
  });

  it("ends with a message to everybody who heard of it, also of earlier news and of one that was on the way", () => {
    const end = { do: "end", how: "resolved", to: ["a", "b", "c"] };
    expect(planOf(alert({ closing: "resolved", heard: ["c", "a"], told: ["~b", "a"] }), setup({ status: "resolved" }), null, at(1))).toEqual(end);
    // resolved by a hub that does not know of alerts, and taken by somebody
    expect(planOf({ ...told, ackedAt: at(1) }, setup({ status: "ignored" }), null, at(1))).toEqual({ do: "end", how: "ignored", to: ["a"] });
    // of what nobody heard nobody hears that it is over; also when its source is off
    expect(planOf(alert({ closing: "resolved" }), setup({ status: "resolved" }), null, at(1))).toEqual({ do: "drop" });
    expect(planOf({ ...told, closing: "resolved" }, setup({ status: "resolved", enabled: false }), null, at(1)).do).toBe("end");
  });

  it("waits for the end of maintenance, and asks every minute whether it was ended early", () => {
    for (const a of [alert(), told, { ...told, closing: "resolved" }]) {
      expect(planOf(a, setup({ escalations: steps }), { until: at(100) }, at(10))).toEqual({ do: "wait", nextAt: at(11) });
      expect(planOf(a, setup({ escalations: steps }), { until: new Date(at(10).getTime() + 20_000) }, at(10))).toEqual({ do: "wait", nextAt: new Date(at(10).getTime() + 20_000) });
    }
  });

  it("does not announce what is turned off, and keeps what somebody has to hear the end of", () => {
    for (const s of [setup({ enabled: false }), setup({ alertOn: ["rising"] })]) {
      expect(planOf(alert(), s, null, at(1))).toEqual({ do: "drop" });
      expect(planOf(alert({ heard: ["a"] }), s, null, at(1))).toEqual({ do: "wait", nextAt: at(6) }); // it may be turned on again
    }
    expect(planOf(told, setup({ enabled: false, escalations: steps }), null, at(10))).toEqual({ do: "wait", nextAt: at(15) });
  });
});
