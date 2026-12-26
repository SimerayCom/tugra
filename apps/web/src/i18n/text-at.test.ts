import { describe, it, expect } from "vitest";
import { textAt } from "./text-at";

describe("textAt", () => {
  const tree = { a: { b: "plain", n: { one: "{n} app", other: "{n} apps" }, group: { other: { x: "y" } } } };
  it("reads a plain text, and the general form of a text with plural forms", () => {
    expect(textAt(tree, "a.b")).toBe("plain");
    expect(textAt(tree, "a.n")).toBe("{n} apps");
  });
  it("gives no text for a missing key or a group", () => {
    expect(textAt(tree, "a.zz")).toBeUndefined();
    expect(typeof textAt(tree, "a.group")).toBe("object");
  });
});
