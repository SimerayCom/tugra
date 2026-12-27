import { formatJson, formatTable, printError, printJson, printLine, printNote, printRow, printText } from "./output";

describe("output", () => {
  it("formats pretty JSON", () => {
    expect(formatJson({ a: 1 })).toBe('{\n  "a": 1\n}');
  });

  it("formats an aligned table with a header row", () => {
    const out = formatTable(
      [
        { id: "1", name: "alpha" },
        { id: "22", name: "b" },
      ],
      [
        { key: "id", header: "ID" },
        { key: "name", header: "NAME" },
      ],
    );
    const lines = out.split("\n");
    expect(lines[0]).toMatch(/^ID\s+NAME$/);
    expect(out).toContain("alpha");
    // columns are left-aligned to the widest cell
    expect(lines[1].startsWith("1 ")).toBe(true);
  });

  it("renders (none) for an empty result set", () => {
    expect(formatTable([], [{ key: "id", header: "ID" }])).toBe("(none)");
  });

  it("only renders the selected columns — a secret field never leaks", () => {
    const out = formatTable([{ id: "1", token: "tugra_pat_SECRET", password: "hunter2" }], [{ key: "id", header: "ID" }]);
    expect(out).not.toContain("SECRET");
    expect(out).not.toContain("hunter2");
  });

  it("degrades to (none) for a non-array input (a misbehaving hub response)", () => {
    expect(formatTable(undefined as unknown as never, [{ key: "id", header: "ID" }])).toBe("(none)");
    expect(formatTable("oops" as unknown as never, [{ key: "id", header: "ID" }])).toBe("(none)");
  });

  it("renders null/undefined cells as empty strings", () => {
    const out = formatTable([{ id: "1", ip: null }], [
      { key: "id", header: "ID" },
      { key: "ip", header: "IP" },
    ]);
    expect(out.split("\n")[1]).toBe("1");
  });

  describe("a text from the hub cannot steer the terminal", () => {
    const ESC = "\u001b";
    const name = `web${ESC}[2K\rdb\u202e\n  other: 0 apps`;
    const written = (stream: "stdout" | "stderr", run: () => void): string => {
      const w = jest.spyOn(process[stream], "write").mockImplementation(() => true);
      try {
        run();
        return w.mock.calls.map((c) => String(c[0])).join("");
      } finally {
        w.mockRestore();
      }
    };
    it("a table cell stays in its row and its column", () => {
      const out = formatTable([{ name, state: "ok" }, { name: "b", state: "ok" }], [{ key: "name", header: "NAME" }, { key: "state", header: "STATE" }]);
      const lines = out.split("\n");
      expect(lines).toHaveLength(3);
      expect(lines[1]).toBe("web db   other: 0 apps  ok");
      expect(lines[1].indexOf("ok")).toBe(lines[2].indexOf("ok"));
    });
    it("a row, a note and an error carry no control characters; a row and a note are one line each", () => {
      expect(written("stdout", () => printRow(`  ${name}: 1`))).toBe("  web db   other: 0 apps: 1\n");
      expect(written("stderr", () => printNote(name))).toBe("web db   other: 0 apps\n");
      expect(written("stderr", () => printError(new Error(`${ESC}]0;t\u0007no`)))).toBe("error: no\n");
      expect(written("stdout", () => printLine(`a\tb\n${ESC}[31mc${ESC}[0m`))).toBe("a\tb\nc\n");
    });
    it("a log is as it is in a file, and without control characters on a terminal", () => {
      const was = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
      const log = (isTTY: boolean): string => {
        Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
        return written("stdout", () => printText(`${ESC}[31mred${ESC}[0m 1%\r2%`));
      };
      try {
        expect(log(false)).toBe(`${ESC}[31mred${ESC}[0m 1%\r2%\n`);
        expect(log(true)).toBe("red 1%\n2%\n");
      } finally {
        if (was) Object.defineProperty(process.stdout, "isTTY", was);
        else delete (process.stdout as { isTTY?: boolean }).isTTY;
      }
    });
    it("--json gives the text as it is, escaped", () => {
      expect(JSON.parse(written("stdout", () => printJson({ name })))).toEqual({ name });
      expect(written("stdout", () => printJson({ name, more: "\u009b2K\u007f" }))).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
    });
  });
});
