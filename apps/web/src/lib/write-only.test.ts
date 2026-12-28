import { describe, expect, it } from "vitest";
import { isUntouched, sendable, writeOnlyChange } from "./write-only";

const held = { key: "PW", value: "", writeOnly: true, held: true };
const open = { key: "URL", value: "u" };

describe("write-only rows of the env editor", () => {
  it("a held value nobody replaced is not sent; an ordinary empty value is", () => {
    expect(isUntouched(held)).toBe(true);
    expect(isUntouched({ key: "EMPTY", value: "" })).toBe(false);
    expect(sendable([held, open, { ...held, value: "new" }])).toEqual([open, { ...held, value: "new" }]);
  });

  it("says nothing when the marks are as stored, whatever the values are", () => {
    expect(writeOnlyChange([open, held], ["PW"])).toBeUndefined();
    expect(writeOnlyChange([{ ...held, value: "new" }], ["PW"])).toBeUndefined();
  });

  it("names a deleted row, and a new mark", () => {
    expect(writeOnlyChange([open], ["PW"])).toEqual({ remove: ["PW"] });
    expect(writeOnlyChange([{ ...open, writeOnly: true }, held], ["PW"])).toEqual({ writeOnly: ["PW", "URL"] });
    expect(writeOnlyChange([{ ...open, writeOnly: true }], ["PW"])).toEqual({ writeOnly: ["URL"], remove: ["PW"] });
  });

  it("a mark taken off together with a new value is sent", () => {
    expect(writeOnlyChange([{ ...held, value: "new", writeOnly: false }], ["PW"])).toEqual({ writeOnly: [] });
  });

  it("an older hub that knows no such variables is asked nothing", () => {
    expect(writeOnlyChange([{ ...open, writeOnly: true }], undefined)).toBeUndefined();
  });
});
