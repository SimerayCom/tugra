import { spawnSync } from "node:child_process";
import { LOG_OUTPUT_BYTES, newestLines, newestOutputScript, wholeLines } from "./newest-output";

const run = (script: string) => {
  const r = spawnSync("bash", ["-c", newestOutputScript(script)], { encoding: "utf8" });
  return { exitCode: r.status, output: r.stdout };
};

describe("newest output", () => {
  it("keeps the last lines of a long output and the exit code of the command", () => {
    const r = run('i=0; while [ $i -lt 9000 ]; do echo "line $i of the log"; i=$((i+1)); done; echo last >&2; exit 3');
    expect(r.exitCode).toBe(3);
    expect(Buffer.byteLength(r.output)).toBe(LOG_OUTPUT_BYTES);
    const lines = wholeLines(r.output).trimEnd().split("\n");
    expect(lines.at(-1)).toBe("last");
    expect(lines.at(-2)).toBe("line 8999 of the log");
    expect(lines[0]).toMatch(/^line \d+ of the log$/); // the half line at the start is gone
  });

  it("leaves a short output as it is", () => {
    const r = run("echo one; echo two");
    expect(r).toEqual({ exitCode: 0, output: "one\ntwo\n" });
    expect(wholeLines(r.output)).toBe("one\ntwo\n");
  });

  it("gives nothing of one endless line: half of a value could not be hidden", () => {
    expect(wholeLines("x".repeat(LOG_OUTPUT_BYTES))).toBe("");
  });

  it("newestLines keeps the end within the limit and says when older lines were left out", () => {
    expect(newestLines("a\nb\nc\n")).toEqual({ lines: ["a", "b", "c"], truncated: false });
    expect(newestLines("aaaa\nbbbb\ncccc", 10)).toEqual({ lines: ["bbbb", "cccc"], truncated: true });
    expect(newestLines("")).toEqual({ lines: [], truncated: false });
    expect(newestLines("xxxxxx", 4)).toEqual({ lines: ["xxxx"], truncated: true });
  });
});
