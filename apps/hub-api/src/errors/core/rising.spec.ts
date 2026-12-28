import { RISING, risingOver } from "./rising";

describe("an error that happens more often", () => {
  it.each([
    ["five times as often as usual", 50, [10, 10, 10, 10, 10, 10, 10], 10],
    ["a little more often", 49, [10, 10, 10, 10, 10, 10, 10], null],
    ["quiet for days", 20, [0, 0, 0], 0],
    ["a few of a rare one", 19, [0, 0, 0, 0, 0, 0, 0], null],
    ["known since yesterday", 500, [1], null],
    ["known since today", 500, [], null],
    ["one bad day among the quiet ones is part of what is usual", 100, [0, 0, 0, 0, 0, 0, 700], null],
  ])("%s", (_name, count, before, usual) => {
    expect(risingOver(count, before)).toBe(usual);
  });
  it("does not go on for ever: after a week at the new level that is the usual one", () => {
    expect(risingOver(500, Array<number>(RISING.days).fill(500))).toBeNull();
  });
});
