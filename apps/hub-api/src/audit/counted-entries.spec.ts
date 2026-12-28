import { bucketKey, CountedQueue, type CountedRow } from "./counted-entries";

const at = (s: string) => new Date(s);
const row = (bucket: string, when: string, key?: string) => ({
  actor: "u1", action: "api_token.denied", target: "tok", meta: {}, bucket, count: 1, firstAt: at(when), lastAt: at(when), ...(key ? { tally: { name: "attempts", key } } : {}),
});

describe("bucketKey", () => {
  const e = { actor: "u1", action: "a", target: "x", tokenId: "t" };
  it("is one row per actor, token, action, target and hour", () => {
    const k = bucketKey(e, at("2026-12-28T10:00:00Z"));
    expect(bucketKey(e, at("2026-12-28T10:59:59Z"))).toBe(k);
    expect(bucketKey(e, at("2026-12-28T11:00:00Z"))).not.toBe(k);
    for (const o of [{ actor: "u2" }, { action: "b" }, { target: "y" }, { tokenId: null }]) expect(bucketKey({ ...e, ...o }, at("2026-12-28T10:00:00Z"))).not.toBe(k);
  });
});

describe("CountedQueue", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("writes the first at once and adds up the rest until the next write", async () => {
    const written: CountedRow[][] = [];
    const q = new CountedQueue(async (rows) => void written.push(rows), 1000);
    await q.add(row("b", "2026-12-28T10:00:00Z", "one"));
    expect(written).toHaveLength(1);
    for (let i = 1; i <= 50; i++) await q.add(row("b", `2026-12-28T10:00:${String(i).padStart(2, "0")}Z`, i % 2 ? "one" : "two"));
    expect(written).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(written).toHaveLength(2);
    expect(written[1]).toMatchObject([{ count: 50, firstAt: at("2026-12-28T10:00:01Z"), lastAt: at("2026-12-28T10:00:50Z"), tally: { name: "attempts", counts: { one: 25, two: 25 } } }]);
    await q.close();
  });

  it("an idle bucket is let go, and what is held is written when the hub stops", async () => {
    const written: CountedRow[][] = [];
    const q = new CountedQueue(async (rows) => void written.push(rows), 1000);
    await q.add(row("b", "2026-12-28T10:00:00Z"));
    await jest.advanceTimersByTimeAsync(5000);
    expect(jest.getTimerCount()).toBe(0);
    await q.add(row("b", "2026-12-28T10:00:10Z"));
    await q.add(row("b", "2026-12-28T10:00:11Z"));
    await q.close();
    expect(written.flat().reduce((n, r) => n + r.count, 0)).toBe(3);
  });
});
