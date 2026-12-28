import { describe, expect, it } from "vitest";
import { boundValueCount, diffDoc, emptyDoc, setPasswordFrom, setSecret } from "./import-mapping";
import type { ImportResolved } from "./types";

const APP = "app:srv:web";
const DB = "db:srv:main";
const from = { providerId: "p1", remoteKey: "secret/web#KEY" };
const start = () => emptyDoc({ sourceKind: "coolify", scopeKey: "team-1" });

describe("secret store choices in the mapping", () => {
  it("adds and removes a variable, leaving no empty entry behind", () => {
    const bound = setSecret(start(), APP, "KEY", from);
    expect(bound.items[APP]).toEqual({ secrets: { KEY: from } });
    expect(setSecret(bound, APP, "KEY", null).items).toEqual({});
  });

  it("keeps the item's other overrides", () => {
    const named = { ...start(), items: { [DB]: { name: "ledger" } } };
    const bound = setPasswordFrom(named, DB, from);
    expect(bound.items[DB]).toEqual({ name: "ledger", passwordFrom: from });
    expect(setPasswordFrom(bound, DB, null).items[DB]).toEqual({ name: "ledger" });
  });

  it("shows a store choice in the upload differences", () => {
    expect(diffDoc(start(), setSecret(start(), APP, "KEY", from))).toEqual([{ itemRef: APP, field: "secrets", from: undefined, to: "KEY=p1:secret/web#KEY" }]);
  });

  it("counts only the values of items that will be created", () => {
    const resolved = { effective: [{ status: "pending", secrets: { A: from, B: from } }, { status: "pending", passwordFrom: from }, { status: "excluded", secrets: { C: from } }] } as unknown as ImportResolved;
    expect(boundValueCount(resolved)).toBe(3);
    expect(boundValueCount(null)).toBe(0);
  });
});
