import { describe, expect, it } from "vitest";
import { FIREBASE_APP_ID, lastDays, looksLikeKey, namesOf, stackText, wrongName, type ErrorSample } from "./app-errors";

describe("errors of apps", () => {
  it("fills the days without an error, over the end of a year", () => {
    const now = Date.parse("2027-01-01T00:30:00Z");
    expect(lastDays([{ day: "2026-12-31", count: 4, people: 2 }, { day: "2026-11-01", count: 9, people: 1 }], 3, now)).toEqual([
      { day: "2026-12-30", count: 0, people: 0 }, { day: "2026-12-31", count: 4, people: 2 }, { day: "2027-01-01", count: 0, people: 0 },
    ]);
  });

  it("reads names from lines and commas, and finds the one that is none", () => {
    expect(namesOf(" cart.size\nplan, plan\n\n")).toEqual(["cart.size", "plan"]);
    expect([wrongName(["a.b", "x:y-z_1"]), wrongName(["ok", "e-mail@x"]), wrongName(["a".repeat(101)])]).toEqual([null, "e-mail@x", "a".repeat(101)]);
  });

  it("writes a stack trace as text", () => {
    const s = { thrown: [{ type: "TypeError", message: "x is null", frames: [{ fn: "total", file: "cart.ts", line: 4, app: true }, { fn: "", file: "", app: false }] }, { type: "", message: "gone", frames: [{ fn: "read", file: "db.ts", app: false }] }] } as unknown as ErrorSample;
    expect(stackText(s)).toBe("TypeError: x is null\n    at total (cart.ts:4)\n    at ?\nCaused by: gone\n    at read (db.ts)");
  });

  it("knows a key file and an app id by their form", () => {
    expect([looksLikeKey('{"client_email":"a@b","private_key":"k"}'), looksLikeKey('{"client_email":"a@b"}'), looksLikeKey("null"), looksLikeKey("{")]).toEqual([true, false, false, false]);
    expect(["1:1234567890:android:0a1b2c3d4e5f", "com.shop.app", "1:12:windows:0a1b2c"].map((x) => FIREBASE_APP_ID.test(x))).toEqual([true, false, false]);
  });
});
