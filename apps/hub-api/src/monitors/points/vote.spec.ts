import { unknown, type PointResult } from "./target";
import { upsideDown, verdict } from "./vote";

const point = (state: "up" | "down", msg: string = state === "up" ? "HTTP 200" : "timeout"): PointResult => ({ serverId: "s", state, reason: null, ms: 50, msg });
const own = (up: boolean) => ({ up, ms: 9, msg: up ? "HTTP 200" : "HTTP 503", ...(up ? {} : { cause: "cf:522" }) });
const off = unknown("s", "offline");

describe("the verdict of several places", () => {
  it("without a server that could look the hub decides alone", () => {
    expect(verdict(own(false), [])).toEqual(own(false));
    expect(verdict(own(false), [off, off])).toEqual(own(false));
  });

  it("needs more than half of the places for an outage", () => {
    expect(verdict(own(false), [point("up"), point("up")])).toEqual({ up: true, ms: 50, msg: "HTTP 200 (up from 2 of 3 places)" });
    expect(verdict(own(false), [point("up")]).up).toBe(true); // one against one
    expect(verdict(own(false), [point("down"), point("up")])).toEqual({ up: false, ms: 9, msg: "HTTP 503 (down from 2 of 3 places)", cause: "cf:522" });
    expect(verdict(own(true), [point("down"), point("down")])).toEqual({ up: false, ms: 50, msg: "timeout (down from 2 of 3 places)" });
  });

  it("a server that is offline has no vote, neither for nor against", () => {
    expect(verdict(own(true), [off, off, off]).up).toBe(true);
    expect(verdict(own(false), [point("down"), off]).up).toBe(false);
    expect(verdict(own(true), [point("down"), off]).up).toBe(true);
  });

  it("says nothing about places when they agree", () => {
    expect(verdict(own(true), [point("up"), off]).msg).toBe("HTTP 200");
    expect(verdict(own(false), [point("down")]).msg).toBe("HTTP 503");
  });

  it("upside down turns the votes, not what is unknown", () => {
    expect(upsideDown(point("down"))).toMatchObject({ state: "up", msg: "timeout (inverted)" });
    expect(upsideDown(off)).toBe(off);
  });
});
