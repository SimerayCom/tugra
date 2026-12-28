import { parseDotenv } from "./dotenv";
import { argvOf, megabytesOf, secondsOf } from "./fields";
import { TomlError, parseToml } from "./toml";

const toml = (s: string) => JSON.parse(JSON.stringify(parseToml(s)));

describe("parseToml", () => {
  it("reads tables, lists of tables, dotted names and inline tables, every scalar as it was written", () => {
    expect(
      toml(`# a comment
title = "x" # after a value
ratio = 1.10
on = true
when = 2026-12-28 07:32:00
[a.b]
"quoted key" = 'C:\\path'
c.d = 1_000
[[list]]
n = 1
[[list]]
n = 2
  [list.sub]
  z = { x = 1, y.z = [1, "two", [3], ] }
[a]
late = "ok"
`),
    ).toEqual({
      title: "x",
      ratio: "1.10",
      on: "true",
      when: "2026-12-28T07:32:00",
      a: { b: { "quoted key": "C:\\path", c: { d: "1_000" } }, late: "ok" },
      list: [{ n: "1" }, { n: "2", sub: { z: { x: "1", y: { z: ["1", "two", ["3"]] } } } }],
    });
  });

  it("reads escapes and texts of several lines", () => {
    expect(toml('a = "tab\\tquote\\" \\u00e7"')).toEqual({ a: 'tab\tquote" ç' });
    expect(toml('a = """\nfirst\nsecond \\\n   joined"""\nb = \'\'\'\nraw \\n\n\'\'\'')).toEqual({ a: "first\nsecond joined", b: "raw \\n\n" });
    expect(toml('a = """say "hi""""')).toEqual({ a: 'say "hi"' });
  });

  it("names the line of what is broken and never quotes it", () => {
    for (const [text, line] of [["a = 1\nb = secret-value", 2], ['a = "open', 1], ["[a]\n[a]", 2], ["a = 1\na = 2", 2], ["a = [1, 2", 1], ["a = { b = 1", 1], ["[a\n", 1], ["= 1", 1], ['a = "\\q"', 1], ["a = 1 2", 1]] as const) {
      let error: unknown;
      try {
        parseToml(text);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(TomlError);
      expect((error as TomlError).line).toBe(line);
      expect((error as TomlError).message).not.toContain("secret-value");
    }
  });

  it("cannot be used to reach a prototype or to exhaust the stack", () => {
    const t = parseToml('__proto__.polluted = "yes"\n[constructor.prototype]\nx = "1"');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(Object.keys(t)).toEqual(["__proto__", "constructor"]);
    expect(() => parseToml(`a = ${"[".repeat(5000)}`)).toThrow(TomlError);
    expect(() => parseToml(`${"a.".repeat(5000)}a = 1`)).toThrow(TomlError);
  });
});

describe("parseDotenv", () => {
  it("reads quotes, comments, export and values of several lines; the last of two wins", () => {
    expect(parseDotenv('# c\nexport A=1\nB = two words # note\nC="x\\ny"\nD=\'$raw # kept\'\nE="-----BEGIN\nabc\n-----END"\nA=3\nF=\nnot a line\n=5\nG=a#b')).toEqual([
      { key: "A", value: "3" },
      { key: "B", value: "two words" },
      { key: "C", value: "x\ny" },
      { key: "D", value: "$raw # kept" },
      { key: "E", value: "-----BEGIN\nabc\n-----END" },
      { key: "F", value: "" },
      { key: "G", value: "a#b" },
    ]);
  });

  it("a key pasted without quotes is one value, and no piece of it becomes a name", () => {
    const bad: number[] = [];
    expect(parseDotenv(`KEY=-----BEGIN KEY-----\nabc=\n-----END KEY-----\nA=1\n${"x".repeat(60)}==\nab+/c=1`, (n) => bad.push(n))).toEqual([
      { key: "KEY", value: "-----BEGIN KEY-----\nabc=\n-----END KEY-----" },
      { key: "A", value: "1" },
    ]);
    expect(bad).toEqual([5, 6]);
  });
});

describe("argvOf", () => {
  it("splits like a shell, and leaves to a shell what only a shell can do", () => {
    expect(argvOf(`node server.js --name "my app" 'a b' c\\ d ""`)).toEqual(["node", "server.js", "--name", "my app", "a b", "c d", ""]);
    for (const c of ["npm run migrate && npm start", "serve -p $PORT", 'echo "$HOME"', "NODE_ENV=production node x.js", "a | b", "node *.js", "echo 'open", "a\nb"]) expect(argvOf(c)).toEqual(["sh", "-c", c]);
    expect(argvOf("  ")).toEqual([]);
  });
});

describe("sizes and times", () => {
  it("reads the units platforms use, and nothing else", () => {
    expect(["15", "15s", "1m30s", "2h", "500ms", "0s", "soon", ""].map(secondsOf)).toEqual([15, 15, 90, 7200, 1, 0, undefined, undefined]);
    expect(["512", "512mb", "1gb", "0.5 GB", "many"].map(megabytesOf)).toEqual([512, 512, 1024, 512, undefined]);
  });
});
