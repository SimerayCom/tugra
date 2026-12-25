import { archOf, cleanOutput, waitedUntil } from "./test-engine.service";

describe("what is kept of a test's output", () => {
  it("nothing in it can act on the terminal of whoever reads it", () => {
    const osc = "\u001b]52;c;ZXZpbA==\u0007";
    expect(cleanOutput(`a\u001b[31mred\u001b[0m ${osc}b\u001b]0;title\u001b\\c \u001bcd\u001b[?25l\u001b[2J\u001b(Be\u0000\u0008\u009b31mf`)).toBe("ared bc de31mf");
    expect(cleanOutput("10%\r50%\r100%\r\ndone\tok\n")).toBe("10%\n50%\n100%\ndone\tok\n");
    expect(cleanOutput("a\u001b]8;;never closed\nthe next line stays")).toBe("a\nthe next line stays");
    // eslint-disable-next-line no-control-regex
    expect(cleanOutput(Array.from({ length: 256 }, (_, i) => `${String.fromCharCode(i)}x`).join(""))).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  });
  it("masks credentials, also one whose beginning the agent cut off", () => {
    expect(cleanOutput("postgres://app:s3cretpass@db/x")).not.toContain("s3cretpass");
    const rest = "3cretpass@db/x\nPASS last line";
    expect(cleanOutput(rest)).toContain("3cretpass"); // a whole output: nothing was cut
    const cut = cleanOutput(`${rest}\n${"y".repeat(60_000)}`);
    expect(cut).not.toContain("3cretpass");
    expect(cleanOutput(`3cretpass@db${"y".repeat(70_000)}end`)).toMatch(/^y+end$/);
  });
});

it("the processor a server reports is named as images name it, or not at all", () => {
  expect(["x86_64", "amd64", "aarch64", "arm64", "riscv64", "", null].map(archOf)).toEqual(["amd64", "amd64", "arm64", "arm64", null, null, null]);
});

it("waits add up per reason and never run backwards", () => {
  const at = (s: number) => new Date(s * 1000);
  expect(waitedUntil({ reason: null, reasonAt: null, waitedMs: {} }, at(5))).toEqual({});
  expect(waitedUntil({ reason: "no_room", reasonAt: at(1), waitedMs: { no_room: 500, offline: 7 } }, at(5))).toEqual({ no_room: 4500, offline: 7 });
  expect(waitedUntil({ reason: "no_room", reasonAt: at(9), waitedMs: {} }, at(5))).toEqual({ no_room: 0 });
});
