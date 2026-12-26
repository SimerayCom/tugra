import { describe, expect, it } from "vitest";
import { formatMs, lineKeys, placeSpans, type TraceSpan } from "./observe";

const span = (id: string, parent: string | null, at: number, ms: number): TraceSpan => ({ id, parent, name: id, service: "api", kind: 1, at, ms, error: false, message: "", attributes: {}, events: [] });

describe("placeSpans", () => {
  it("puts each span under the one that caused it, by time, with its place in the whole", () => {
    const placed = placeSpans([span("late", "root", 60, 40), span("root", null, 0, 100), span("early", "root", 10, 20), span("deep", "early", 15, 5)]);
    expect(placed.map((p) => [p.span.id, p.depth])).toEqual([["root", 0], ["early", 1], ["deep", 2], ["late", 1]]);
    expect(placed.map((p) => [p.left, p.width])).toEqual([[0, 100], [10, 20], [15, 5], [60, 40]]);
  });

  it("keeps a span whose parent is missing, and those in a loop of parents", () => {
    expect(placeSpans([span("a", "elsewhere", 0, 5)]).map((p) => p.depth)).toEqual([0]);
    expect(placeSpans([span("a", "b", 0, 5), span("b", "a", 1, 5), span("self", "self", 2, 1)]).map((p) => p.span.id).sort()).toEqual(["a", "b", "self"]);
  });

  it("draws a trace without any duration", () => {
    expect(placeSpans([span("a", null, 7, 0)])[0]).toMatchObject({ left: 0, width: 0.5 });
    expect(placeSpans([])).toEqual([]);
  });
});

describe("lineKeys", () => {
  it("keeps the key of every line when newer ones arrive above, equal ones too", () => {
    const line = (at: number, message: string) => ({ at, service: "api", message });
    const before = [line(2, "b"), line(1, "a"), line(1, "a")];
    const keys = lineKeys(before);
    expect(new Set(keys).size).toBe(3);
    expect(lineKeys([line(3, "c"), line(2, "b"), ...before]).slice(2)).toEqual(keys);
  });
});

describe("formatMs", () => {
  it.each([[0.4567, "0.46 ms"], [12.4, "12 ms"], [1500, "1.50 s"], [90_000, "1.5 min"]])("%s", (ms, text) => expect(formatMs(ms)).toBe(text));
});
