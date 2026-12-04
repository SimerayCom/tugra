import { describe, expect, it } from "vitest";
import { lintDotenv } from "./dotenv-lint";

const kinds = (t: string) => lintDotenv(t).map((i) => `${i.line}:${i.kind}`);

describe("lintDotenv", () => {
  it("accepts a clean file with comments, export and blank lines", () => {
    expect(lintDotenv("# comment\n\nexport A=1\nB.c-d=two\nC=\"quoted value\"\n")).toEqual([]);
  });
  it("flags a line with no equals sign and an empty key", () => {
    expect(kinds("JUSTAKEY\n=value")).toEqual(["1:no_equals", "2:empty_key"]);
  });
  it("flags an invalid key name and a duplicate key", () => {
    expect(kinds("1BAD=x\nA B=y\nOK=1\nOK=2")).toEqual(["1:invalid_key", "2:invalid_key", "4:duplicate_key"]);
  });
  it("reads a quoted value across lines and reports one left open", () => {
    expect(kinds('CERT="line1\nline2"\nNEXT=1')).toEqual([]);
    expect(kinds('A=1\nCERT="never closed\nB=2')).toEqual(["2:unterminated"]);
  });
  it("warns, without blocking, about leading or trailing spaces", () => {
    const issues = lintDotenv("KEY =value\nV=trailing \n  LEAD=1");
    expect(issues.map((i) => `${i.line}:${i.kind}:${i.severity}`)).toEqual(["1:whitespace:warning", "2:whitespace:warning", "3:whitespace:warning"]);
  });
});
