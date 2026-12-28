import { decide, firstSeen, occurred, type GroupState, type Occurrence } from "./state";
import { compareReleases } from "./version";

describe("compareReleases", () => {
  it.each([
    ["1.4.2", "1.4.10", -1],
    ["v2.0", "2.0.0", 0],
    ["1.0.0-beta.2", "1.0.0-beta.10", -1],
    ["1.0.0-beta.2", "1.0.0", -1],
    ["1.4.2 (381)", "1.4.2 (380)", 1],
    ["1.4.2+381", "1.4.2 (381)", 0],
    ["1.4.2 (9)", "1.4.3 (1)", -1],
    ["381", "42", 1],
    ["same", "same", 0],
  ])("%s against %s is %s", (a, b, want) => {
    expect(compareReleases(a, b)).toBe(want);
    expect(compareReleases(b, a)).toBe(want === 0 ? 0 : -want);
  });
  it.each([["3f2a1b9c", "77aa01b"], ["1.4.2", "381"], ["", "1.0"], ["main", "1.0"]])("%s and %s have no order", (a, b) => expect(compareReleases(a, b)).toBeNull());
});

const T = 1_000_000;
const at = (t: number, release: string | null = null): Occurrence => ({ at: t, release });
const all = (os: Occurrence[], from?: GroupState) => os.reduce<GroupState | undefined>((g, o) => (g ? occurred(g, o).state : firstSeen(o)), from)!;

describe("a group", () => {
  it("knows its first and last error in whatever order they arrive", () => {
    const os = [at(T, "1.1"), at(T - 5, "1.0"), at(T + 9, "1.2"), at(T + 3, "1.1")];
    for (const order of [os, [...os].reverse()]) expect(all(order)).toMatchObject({ count: 4, firstAt: T - 5, firstRelease: "1.0", lastAt: T + 9, lastRelease: "1.2", status: "open" });
  });

  it("counts several at once", () => expect(occurred(firstSeen({ ...at(T), count: 3 }), { ...at(T + 1), count: 7 }).state.count).toBe(10));

  it("opens again on a new error after the fix, not on an old one that arrives late", () => {
    const fixed = decide(firstSeen(at(T)), "resolved", T + 100);
    expect(occurred(fixed, at(T + 50))).toMatchObject({ returned: false, state: { status: "resolved", count: 2 } });
    expect(occurred(fixed, at(T + 150))).toMatchObject({ returned: true, state: { status: "open", resolvedAt: null, returnedAt: T + 150 } });
  });

  it("does not open again for a release older than the fix", () => {
    const fixed = decide(firstSeen(at(T, "1.0")), "resolved", T + 100, "2.0");
    expect(occurred(fixed, at(T + 200, "1.9")).returned).toBe(false);
    for (const release of ["2.0", "2.1", null, "3f2a1b9c"]) expect(occurred(fixed, at(T + 200, release)).returned).toBe(true);
  });

  it("goes on counting when it is ignored, and stays ignored", () => {
    expect(occurred(decide(firstSeen(at(T)), "ignored", T), at(T + 200))).toMatchObject({ returned: false, state: { status: "ignored", count: 2 } });
  });

  it("forgets the fix when somebody opens it again", () => {
    expect(decide(decide(firstSeen(at(T)), "resolved", T, "2.0"), "open", T + 1)).toMatchObject({ status: "open", resolvedAt: null, resolvedIn: null });
  });
});
