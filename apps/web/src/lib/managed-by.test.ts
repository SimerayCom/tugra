import { describe, it, expect } from "vitest";
import type { TakeoverView } from "@tugra/shared";
import { appSigns } from "./managed-by";

const takeover = (status: string, over: Record<string, unknown> = {}) =>
  ({ status, items: [{ itemRef: "1", name: "web", appId: "a1" }, { itemRef: "2", name: "left", appId: "a2", skipped: true }, { itemRef: "3", name: "db" }], ...over }) as unknown as TakeoverView;

describe("appSigns", () => {
  it("says a move is running from the test until it is verified; a left-out app stays Coolify's", () => {
    for (const s of ["TESTING", "SWAPPING", "SWAPPED"]) expect([...appSigns([takeover(s)])]).toEqual([["a1", "moving"], ["a2", "coolify"]]);
  });

  it("says nothing of an app that has no container on the server", () => {
    const absent = takeover("TESTING", { items: [{ itemRef: "2", name: "left", appId: "a2", skipped: true, issues: ["container_absent"] }, { itemRef: "4", name: "held", appId: "a4", skipped: true, issues: ["container_paused"] }] });
    expect([...appSigns([absent])]).toEqual([["a4", "coolify"]]);
  });

  it("says Coolify runs them while only planned or after a give-back", () => {
    for (const s of ["PLANNED", "GIVING_BACK", "GIVEN_BACK"]) expect(appSigns([takeover(s)]).get("a1")).toBe("coolify");
    expect(appSigns([takeover("FAILED", { reversed: true })]).get("a1")).toBe("coolify");
  });

  it("says nothing once verified, for a failure that was not put back, or with no takeover; only the newest counts", () => {
    expect(appSigns([takeover("VERIFIED"), takeover("TESTING")]).size).toBe(0);
    expect(appSigns([takeover("FAILED")]).size).toBe(0);
    expect(appSigns([]).size).toBe(0);
  });
});
