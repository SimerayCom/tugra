import type { ExternalGroup } from "./connector";
import type { Sample } from "./core/sample";
import { cleanTitle, counted, dayOf, firstRow, stateOf, storable, takenOver, tally, wantsSample, worthKeeping, type Group, type Incoming } from "./ledger";

const HOUR = 3_600_000;
const T = Date.parse("2026-12-28T12:00:00Z");
const sample = (at: number, more: Partial<Sample> = {}): Sample => ({
  at, kind: "error", release: "1.0.0", commit: null, thrown: [{ type: "TypeError", message: "x", frames: [{ fn: "total", file: "/app/cart.js", line: 1, app: true }] }], context: {}, keys: {}, steps: [], person: null, trace: null, ...more,
});
const incoming = (key: string, at: number, more?: Partial<Sample>, scope = "api"): Incoming => ({ key, scope, sample: sample(at, more) });
const empty: Group = { status: "open", count: 0, firstAt: T, lastAt: T, firstRelease: null, lastRelease: null, firstCommit: null, lastCommit: null, resolvedAt: null, resolvedIn: null, returnedAt: null };

describe("counting events", () => {
  it("puts them into groups by what was thrown and by service, the oldest first", () => {
    const other = { thrown: [{ type: "RangeError", message: "", frames: [] }] };
    const got = tally([incoming("b", T + 2), incoming("a", T), incoming("c", T, other), incoming("d", T, {}, "worker")]);
    expect(got.map((t) => t.events.map((e) => e.key).join()).sort()).toEqual(["a,b", "c", "d"]);
    expect(got.map((t) => t.fingerprint)).toEqual([...got.map((t) => t.fingerprint)].sort());
  });

  it("keeps the first and the last one with the commit that belongs to it, also when they arrive in the wrong order", () => {
    const { group, days } = counted(empty, [incoming("b", T, { release: "2", commit: "bbbbbbb" }), incoming("a", T - 30 * HOUR, { release: "1", commit: "aaaaaaa" }), incoming("c", T - HOUR, { release: "3", commit: "ccccccc" })]);
    expect(group).toMatchObject({ count: 3, firstAt: T - 30 * HOUR, firstRelease: "1", firstCommit: "aaaaaaa", lastAt: T, lastRelease: "2", lastCommit: "bbbbbbb" });
    expect([...days]).toEqual([["2026-12-28", 2], ["2026-12-27", 1]]);
  });

  it("says when a resolved group came back", () => {
    const resolved: Group = { ...empty, count: 4, status: "resolved", resolvedAt: T };
    expect(counted(resolved, [incoming("a", T - 1)])).toMatchObject({ returned: false, group: { status: "resolved", count: 5 } });
    expect(counted(resolved, [incoming("a", T - 1), incoming("b", T + 1)])).toMatchObject({ returned: true, group: { status: "open", returnedAt: T + 1, count: 6 } });
  });

  it("keeps a few examples of a flood, and one of a new release", () => {
    const flood = Array.from({ length: 1_000 }, (_, i) => incoming(`e${i}`, T + i));
    expect(worthKeeping([], flood).map((e) => e.key)).toEqual(["e0", "e1", "e2", "e3", "e4"]);
    const have = Array.from({ length: 5 }, (_, i) => ({ at: T + i, release: "1.0.0" }));
    expect(worthKeeping(have, flood)).toEqual([]);
    expect(worthKeeping(have, [...flood, incoming("n", T + 1_001, { release: "1.1.0" }), incoming("later", T + HOUR)]).map((e) => e.key)).toEqual(["n", "later"]);
  });
});

describe("taking over a group of a service", () => {
  const x = (more: Partial<ExternalGroup> = {}): ExternalGroup => ({
    id: "i1", kind: "crash", title: "Cart.kt", detail: "", state: "open", link: null, firstAt: T - 48 * HOUR, lastAt: T - HOUR, firstRelease: "1.0", lastRelease: "1.1", sample: "s1",
    days: [{ day: "2026-12-27", count: 5, people: 3 }, { day: "2026-12-28", count: 2, people: 2 }], ...more,
  });
  const had = (days: ExternalGroup["days"]) => new Map(days.map((d) => [d.day, d]));

  it("adds the numbers once, and later only what is new", () => {
    const one = takenOver(firstRow(x(), T), x(), new Map(), T);
    expect([one.row.count, one.days.length]).toEqual([7, 2]);
    const again = takenOver(one.row, x(), had(x().days), T);
    expect([again.row, again.days]).toEqual([one.row, []]);
    const later = x({ days: [{ day: "2026-12-28", count: 6, people: 4 }], lastAt: T });
    expect(takenOver(one.row, later, had(x().days), T)).toMatchObject({ row: { count: 11, lastAt: T }, days: [{ day: "2026-12-28", count: 6, people: 4 }] });
    // part of a day, or a service that lost some: what was counted stays
    expect(takenOver(one.row, x({ days: [{ day: "2026-12-27", count: 1, people: 1 }] }), had(x().days), T)).toMatchObject({ row: { count: 7 }, days: [] });
  });

  it("follows the state of the service when it changes there, and keeps what was decided here until then", () => {
    const open = { ...firstRow(x(), T), count: 7 };
    const resolved = { ...open, status: "resolved" as const, resolvedAt: T };
    expect(takenOver(resolved, x(), had(x().days), T + 1).row.status).toBe("resolved");
    expect(takenOver(open, x({ state: "resolved" }), had(x().days), T + 5)).toMatchObject({ row: { status: "resolved", resolvedAt: T + 5, externalState: "resolved" }, returned: false });
    expect(takenOver({ ...resolved, externalState: "resolved" }, x({ lastAt: T + 9 }), had(x().days), T + 10)).toMatchObject({ row: { status: "open", returnedAt: T + 9 }, returned: true });
  });

  it("opens a group that was resolved here when the error is seen again in a release that has the fix", () => {
    const resolved = { ...firstRow(x(), T), status: "resolved" as const, resolvedAt: T, resolvedIn: "1.2" };
    expect(takenOver(resolved, x({ lastAt: T + HOUR, lastRelease: "1.1" }), new Map(), T + 2 * HOUR).returned).toBe(false);
    expect(takenOver(resolved, x({ lastAt: T + HOUR, lastRelease: "1.2" }), new Map(), T + 2 * HOUR)).toMatchObject({ returned: true, row: { status: "open" } });
  });

  it("keeps a group resolved when the service does not say when, and has nothing new", () => {
    const today = x({ lastAt: null, days: [{ day: "2026-12-28", count: 2, people: 2 }] });
    const resolved = { ...firstRow(today, T), count: 2, status: "resolved" as const, resolvedAt: T + 1 };
    expect(takenOver(resolved, today, had(today.days), T + HOUR)).toMatchObject({ returned: false, row: { status: "resolved", lastAt: T } });
    expect(takenOver(resolved, { ...today, days: [{ day: "2026-12-28", count: 3, people: 2 }] }, had(today.days), T + HOUR)).toMatchObject({ returned: true, row: { count: 3, lastAt: T + HOUR } });
  });

  it("does not take an event of yesterday that arrives late for one after the fix", () => {
    const [yesterday, today] = ["2026-12-27", "2026-12-28"];
    const before = x({ lastAt: null, days: [{ day: yesterday, count: 3, people: 1 }, { day: today, count: 5, people: 1 }] });
    const resolved = { ...firstRow(before, T), count: 8, status: "resolved" as const, resolvedAt: T };
    const late = { ...before, days: [{ day: yesterday, count: 4, people: 1 }, { day: today, count: 5, people: 1 }] };
    expect(takenOver(resolved, late, had(before.days), T + HOUR)).toMatchObject({ returned: false, row: { status: "resolved", count: 9, lastAt: T } });
  });

  it("manages with a service that does not say when, and never dates anything in the future", () => {
    expect(firstRow(x({ firstAt: null, lastAt: null }), T)).toMatchObject({ firstAt: Date.parse("2026-12-27T00:00:00Z"), lastAt: T });
    expect(firstRow(x({ firstAt: null, lastAt: null, days: [] }), T)).toMatchObject({ firstAt: T, lastAt: T });
    expect(firstRow(x({ lastAt: T + 99 }), T).lastAt).toBe(T);
  });

  it("asks for an example when there is none, for a new release, and once a day", () => {
    const have = [{ at: T - HOUR, release: "1.1" }];
    expect([wantsSample([], null, x(), T), wantsSample([], "s1", x(), T), wantsSample([], null, x({ sample: null }), T)]).toEqual([true, false, false]);
    expect([wantsSample(have, "s0", x(), T), wantsSample(have, "s0", x({ lastRelease: "1.2" }), T), wantsSample(have, "s0", x(), T + 24 * HOUR)]).toEqual([false, true, true]);
  });

  it("leaves out what the database refuses, and nothing else", () => expect([storable("a\0b"), storable("x\ud83d"), storable("\ude00y"), storable("ok 😀")]).toEqual(["ab", "x", "y", "ok 😀"]));

  it("hides personal data in a title", () => expect(cleanTitle("no cart\n for ann@example.com", 100)).toBe("no cart for [email]"));
});

describe("the state of a source", () => {
  const s = { appId: null, enabled: true, failure: null, lastEventAt: null, syncedAt: null, createdAt: new Date(T) };
  it.each([
    ["waiting", s],
    ["off", { ...s, enabled: false, failure: "auth" }],
    ["failing", { ...s, failure: "auth" }],
    ["empty", { ...s, syncedAt: new Date(T) }],
    ["ok", { ...s, syncedAt: new Date(T), lastEventAt: new Date(T - 99 * HOUR) }],
    ["stale", { ...s, syncedAt: new Date(T - 3 * HOUR), lastEventAt: new Date(T) }],
    ["stale", { ...s, createdAt: new Date(T - 3 * HOUR) }],
    ["empty", { ...s, appId: "a", createdAt: new Date(T - 99 * HOUR) }],
    ["ok", { ...s, appId: "a", lastEventAt: new Date(T - 99 * HOUR) }],
  ])("%s", (state, row) => expect(stateOf(row, T)).toBe(state));
});

it("names a day in UTC", () => expect(dayOf(Date.parse("2026-12-28T23:59:59.999Z"))).toBe("2026-12-28"));
