import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The .env the scripts write is read by docker compose, and by the scripts themselves: both must see the same bytes.
const SCRIPTS = join(__dirname, "..", "..", "..", "..", "scripts");
const script = (f: string): string => readFileSync(join(SCRIPTS, f), "utf8");
const INSTALL = script("install.sh");
// The real .env helpers of install.sh (everything between their header and the first code that uses them).
const HELPERS = INSTALL.slice(INSTALL.indexOf("# --- idempotent .env helpers"), INSTALL.indexOf("# Resolve the ports:"))
  .replace(/# Refuse, before anything is written[\s\S]*$/, "");
const fn = (src: string, name: string): string => new RegExp(`^${name}\\(\\) \\{[^\\n]*\\}$|^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m").exec(src)![0];

/**
 * How docker compose reads an env file, after https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/#env-file-syntax
 * ("unquoted and double-quoted values have interpolation applied", "inline comments for unquoted values must be preceded
 * with a space", "single-quoted values are used literally", "quotes can be escaped with \", "common shell escape
 * sequences including \n, \r, \t and \\ are supported in double-quoted values"). A model, not compose itself.
 */
function composeRead(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  const expand = (s: string): string =>
    s.replace(/\$(?:(\$)|\{([A-Za-z_]\w*)(?::?-([^}]*))?\}|([A-Za-z_]\w*))/g, (_m, esc, braced, dflt, named) => (esc ? "$" : (env[braced ?? named] ?? dflt ?? "")));
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z_]\w*)=(.*)$/.exec(line);
    if (!m) continue;
    const v = m[2].replace(/^\s+/, "");
    const q = v[0];
    if (q !== "'" && q !== '"') {
      env[m[1]] = expand(v.split(" #")[0].replace(/\s+$/, ""));
      continue;
    }
    let out = "";
    let closed = false;
    for (let i = 1; i < v.length && !closed; i++) {
      if (v[i] === "\\" && i + 1 < v.length) {
        const n = v[++i];
        if (n === q) out += n;
        else out += "\\" + n;
      } else if (v[i] === q) closed = true;
      else out += v[i];
    }
    if (!closed) throw new Error(`unterminated quote: ${m[1]}`);
    env[m[1]] = q === "'" ? out : expand(out.replace(/\\([\\$nrt])/g, (_m, c) => ({ $: "$$", n: "\n", r: "\r", t: "\t" })[c as string] ?? c));
  }
  return env;
}

// [value, its form in the file]; null = as it is (byte-identical to what was written before quoting existed).
const VALUES: Array<[string, string | null]> = [
  ["0123abcdef", null],
  ["aGVsbG8+d29ybGQ/Zm9v==", null],
  ["postgresql://tugra:ab12@postgres:5432/tugra?schema=public", null],
  ["https://tugra.example.com", null],
  ["", null],
  ["two words", null],
  ["a#b", null],
  ["O'Brien", null],
  ['say "hi"', null],
  ["back\\slash", null],
  ["end\\", null],
  ["pa$word", "'pa$word'"],
  ["pa$$w${HOME}", "'pa$$w${HOME}'"],
  ["a$", "'a$'"],
  ["pass #1", "'pass #1'"],
  ["#lead", "'#lead'"],
  [" outer ", "' outer '"],
  ["'quoted'", '"\'quoted\'"'],
  ['"quoted"', "'\"quoted\"'"],
  ["it's $5 \"x\" \\n #y", '"it\'s \\$5 \\"x\\" \\\\n #y"'],
  ["a\\'$b", '"a\\\\\'\\$b"'],
];
const REFUSED = ["two\nlines", "a\rb", "it's #x \\"];

describe(".env values survive docker compose's parsing", () => {
  const dir = mkdtempSync(join(tmpdir(), "env-quote-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let n = 0;
  const file = (text = ""): string => {
    const p = join(dir, `${n++}.env`);
    writeFileSync(p, text);
    return p;
  };
  // Values travel in the environment, never in the script text.
  const sh = (env: string, body: string, vars: Record<string, string> = {}) =>
    spawnSync("bash", ["-c", `set -euo pipefail; err() { printf '%s\\n' "$*" >&2; }; ENV_FILE="$F"\n${HELPERS}\n${body}`], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, F: env, ...vars } as NodeJS.ProcessEnv,
    });
  const ok = (env: string, body: string, vars?: Record<string, string>): string => {
    const r = sh(env, body, vars);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    return r.stdout;
  };

  it.each(VALUES)("writes %j so compose and every script reader get it back", (value, form) => {
    const env = file("OTHER=1\n");
    ok(env, 'set_env K "$V"; ensure_env E "$V"', { V: value });
    const line = `K=${form ?? value}`;
    expect(readFileSync(env, "utf8").split("\n")).toEqual(["OTHER=1", line, `E=${form ?? value}`, ""]);
    expect(composeRead(readFileSync(env, "utf8")).K).toBe(value);
    expect(ok(env, "env_get K")).toBe(`${value}\n`);
    for (const other of ["update.sh", "hub-migrate.sh"]) {
      expect(spawnSync("bash", ["-c", `set -euo pipefail; ENV_FILE="$F"\n${fn(script(other), "env_get")}\nenv_get K`], { encoding: "utf8", env: { PATH: process.env.PATH, F: env } as NodeJS.ProcessEnv }).stdout).toBe(`${value}\n`);
    }
    // A re-run leaves the line alone.
    ok(env, 'set_env K "$V"', { V: value });
    expect(readFileSync(env, "utf8")).toContain(`${line}\n`);
  });

  it.each(REFUSED)("refuses %j before writing, without printing it", (value) => {
    const env = file("OTHER=1\n");
    for (const write of ['set_env K "$V"', 'ensure_env K "$V"']) {
      const r = sh(env, write, { V: value });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("K cannot go into");
      expect(r.stderr).not.toContain(value);
      expect(readFileSync(env, "utf8")).toBe("OTHER=1\n");
    }
  });

  it.each([
    [`K='a$b #c'`, "a$b #c"],
    [`K="x y" # note`, "x y"],
    [`K="a\\"b\\\\c\\$d"`, 'a"b\\c$d'],
    [`K='it\\'s'`, "it's"],
    [`K=  spaced  # note`, "spaced"],
    [`K=a$$b`, "a$b"],
    [`K="3000"\r`, "3000"],
  ])("reads the hand-written line %s as compose does", (line, value) => {
    const env = file(`${line}\n`);
    expect(composeRead(`${line.replace(/\r$/, "")}\n`).K).toBe(value);
    expect(ok(env, "env_get K")).toBe(`${value}\n`);
    // Writing the same value back keeps the operator's own form.
    ok(env, 'set_env K "$V"', { V: value });
    expect(readFileSync(env, "utf8")).toBe(`${line}\n`);
  });

  it("prints nothing for a missing key or file", () => {
    expect(ok(file("A=1\n"), "env_get K")).toBe("");
    expect(ok(join(dir, "no-such.env"), "env_get K")).toBe("");
  });

  it("keeps a line compose substitutes into when it is carried over, and quotes a new literal", () => {
    const env = file("K=https://${HOST}\n");
    ok(env, 'carry_env K "$(env_get K)"');
    expect(readFileSync(env, "utf8")).toBe("K=https://${HOST}\n");
    ok(env, 'set_env K "$V"', { V: "https://${HOST}" });
    expect(readFileSync(env, "utf8")).toBe("K='https://${HOST}'\n");
  });

  describe("install.sh --dry-run", () => {
    const URLS = ["--hub-url", "http://10.0.0.5:3000", "--web-url", "http://10.0.0.5:3001"];
    const install = (env: string, args: string[], vars: Record<string, string> = {}) =>
      spawnSync("bash", [join(SCRIPTS, "install.sh"), "--dry-run", "--env-file", env, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...vars } as NodeJS.ProcessEnv });
    const lines = (env: string): string[] => readFileSync(env, "utf8").split("\n").sort();

    it("writes an operator's DNS token so the container gets it unchanged", () => {
      const env = join(dir, "token.env");
      const token = "tok$en #1";
      expect(install(env, ["--domain", "tugra.example.com"], { TUGRA_ACME_DNS_TOKEN: token }).status).toBe(0);
      expect(composeRead(readFileSync(env, "utf8")).ACME_DNS_TOKEN).toBe(token);
    });

    it("reads hand-quoted lines as compose does: a quoted https origin stays https, a quoted password goes into the URL", () => {
      const env = file("HUB_PUBLIC_URL=\"https://p.example.com\"\nWEB_PUBLIC_URL='https://p.example.com'\nPOSTGRES_PASSWORD='s3$cret'\n");
      expect(install(env, []).status).toBe(0);
      const read = composeRead(readFileSync(env, "utf8"));
      expect(read.COOKIE_SECURE).toBe("true");
      expect(read.DATABASE_URL).toBe("postgresql://tugra:s3$cret@postgres:5432/tugra?schema=public");
      expect(lines(env)).toEqual(expect.arrayContaining(['HUB_PUBLIC_URL="https://p.example.com"', "WEB_PUBLIC_URL='https://p.example.com'", "POSTGRES_PASSWORD='s3$cret'"]));
    });

    it("changes no line of an existing install, a password compose substitutes into included", () => {
      const env = file("POSTGRES_PASSWORD=pa$word\n");
      expect(install(env, URLS).status).toBe(0);
      const first = lines(env);
      // Both lines are substituted alike, so the URL still carries the password the database was made with.
      expect(first).toContain("DATABASE_URL=postgresql://tugra:pa$word@postgres:5432/tugra?schema=public");
      expect(install(env, []).status).toBe(0);
      expect(lines(env)).toEqual(first);
    });

    it("refuses a value with a line break before anything is written", () => {
      const env = join(dir, "refused.env");
      const r = install(env, URLS, { TUGRA_VERSION: "1.0.0\nHUB_SIGNING_KEY=x" });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("TUGRA_VERSION cannot go into");
      expect(() => readFileSync(env)).toThrow();
    });
  });

  it("stack check accepts a hand-quoted TUGRA_VERSION", () => {
    const repo = mkdtempSync(join(dir, "repo-"));
    writeFileSync(join(repo, ".env"), 'TUGRA_VERSION="1.2.3"\n');
    const r = spawnSync("bash", ["-c", `. "$L"; _stackcheck_compose() { return 1; }; stackcheck_verify "$R" tugra 1.2.3 || true`], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, L: join(SCRIPTS, "lib", "stackcheck.sh"), R: repo } as NodeJS.ProcessEnv,
    });
    expect(r.stdout.trim()).toBe("TUGRA_STEP error=stack-mismatch:compose");
  });
});
