import { parse } from "yaml";
import { HIDDEN, hideInJson, hideInText, secretValues } from "./hide";

describe("secretValues", () => {
  it("takes what is a secret by its name or its looks, and leaves plain values that also stand elsewhere", () => {
    const v = secretValues([["DB_PASSWORD", "correct horse"], ["ID", "a1b2c3d4e5f6a7b8c9"], ["MAIL", "SG.aB3dE5fG7h.kL9mN1pQ3rS5tU7v"], ["ROOT_PASSWORD", "root"], ["MODE", "production"], ["DATA_DIR", "/var/lib/data1"], ["HOST", "db.example.com"], ["IMAGE", "ghcr.io/acme/storefront-service-v2"], ["API_KEY", "${OTHER}"], ["USE_TOKEN", "true"]], []);
    expect(v).toEqual(expect.arrayContaining(["correct horse", "a1b2c3d4e5f6a7b8c9", "SG.aB3dE5fG7h.kL9mN1pQ3rS5tU7v"]));
    for (const plain of ["root", "production", "/var/lib/data1", "db.example.com", "ghcr.io/acme/storefront-service-v2", "${OTHER}", "true"]) expect(v).not.toContain(plain);
  });

  it("takes the password of an address in any variable, and everything that is certain", () => {
    expect(secretValues([["LINK", "redis://:pass-in-link@cache:6379"]], ["short", null, undefined])).toEqual(expect.arrayContaining(["pass-in-link", "short"]));
  });
});

describe("hideInText", () => {
  it.each([
    ["a known value", "run --with known-value-1", "run --with <hidden>"],
    ["an assignment", "API_KEY: abcdef", "API_KEY: <hidden>"],
    ["a flag", "tool --password abcdef -v", "tool --password <hidden> -v"],
    ["the password of Redis", "redis-server --requirepass abcdef", "redis-server --requirepass <hidden>"],
    ["a password hash", "ada:$2y$05$abcdefghijkl", "ada:<hidden>"],
    ["a password hash with doubled dollars", "ada:$$apr1$$salt$$abcdefgh", "ada:<hidden>"],
  ])("hides %s", (_name, before, after) => {
    expect(hideInText(before, ["known-value-1"])).toBe(after);
  });

  it.each(["KEEP: ${DB_PASSWORD}", "echo $HOME && ls", "price: $5 each", "image: ghcr.io/shop/web:1.2", "healthcheck: curl -f http://localhost:3000/health"])("leaves %s as it is", (text) => {
    expect(hideInText(text, [])).toBe(text);
  });

  it("hides a whole private key", () => {
    const out = hideInText("a\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\nb", []);
    expect(out).toBe(`a\n${HIDDEN}\nb`);
  });
});

describe("a file goes by its structure", () => {
  it.each([
    ["a block under a secret's name", "a:\n  API_KEY: |\n    word one\n    word two\n  b: 1\n", "a:\n  API_KEY: <hidden>\n  b: 1\n"],
    ["a value on the next line", "password:\n  hunter two\nport: 80\n", "password:\n  <hidden>\nport: 80\n"],
    ["a value of several words", "env:\n  DB_PASSWORD: my secret phrase\n  MODE: a b\n", "env:\n  DB_PASSWORD: <hidden>\n  MODE: a b\n"],
    ["a list of assignments", 'env:\n  - "DB_PASSWORD=abc def"\n  - MODE=x y\n', 'env:\n  - "DB_PASSWORD=<hidden>"\n  - MODE=x y\n'],
    ["a value with an anchor", "a:\n  password: &pw hunter2\n  again: *pw\n", "a:\n  password: &pw <hidden>\n  again: *pw\n"],
    ["a number", "a:\n  password: 123456\n  port: 80\n", "a:\n  password: <hidden>\n  port: 80\n"],
    ["words after a flag", 'a:\n  command: ["redis-server", "--requirepass", "pw"]\n', 'a:\n  command: ["redis-server", "--requirepass", "<hidden>"]\n'],
    ["words after a flag, one a line", "a:\n  command:\n    - --password\n    - pw\n    - -v\n", "a:\n  command:\n    - --password\n    - <hidden>\n    - -v\n"],
    ["a file in a file", "a:\n  content: |\n    [main]\n    secret_key = one two\n    port = 1\n", "a:\n  content: |\n    [main]\n    secret_key = <hidden>\n    port = 1\n"],
    ["a comment", "a: 1 # password: one two\nb: 2\n", "a: 1 # password: <hidden>\nb: 2\n"],
    ["JSON", '{"token": "abc", "port": 1}', '{"token": "<hidden>", "port": 1}'],
    ["a file that is no YAML", "[main]\nkey = one two\nport = 80\n", "[main]\nkey = <hidden>\nport = 80\n"],
    ["a name and its value side by side", "env:\n  - name: DB_PASSWORD\n    value: hunter2\n  - name: MODE\n    value: fast\n", "env:\n  - name: DB_PASSWORD\n    value: <hidden>\n  - name: MODE\n    value: fast\n"],
    ["a value one level down", "password:\n  value: hunter2\n", "password:\n  value: <hidden>\n"],
    ["a list that is not of names", "secrets:\n  - hunter2abc\n", "secrets:\n  - <hidden>\n"],
    ["a value that a secret's name points to", "x-a: &pw hunter2\nenvironment:\n  DB_PASSWORD: *pw\n", "x-a: &pw <hidden>\nenvironment:\n  DB_PASSWORD: *pw\n"],
    ["a key in the comments", "a: 1\n# -----BEGIN PRIVATE KEY-----\n# MIIEvQ\n# -----END PRIVATE KEY-----\nb: 2\n", "a: 1\n# <hidden>\nb: 2\n"],
    ["a key without its end, and keeps what follows", "a:\n  content: |\n    -----BEGIN PRIVATE KEY-----\n    MIIE\n  b: 1\n", "a:\n  content: |\n    <hidden>\n  b: 1\n"],
    ["a block in a file that is no valid YAML", "{{- if a }}\npassword: |\n  two words\nport: 80\n", "{{- if a }}\npassword: <hidden>\nport: 80\n"],
    ["the next line in one", "{{- if a }}\npassword:\n  hunter two\nport: 80\n", "{{- if a }}\npassword: <hidden>\nport: 80\n"],
    ["a quote that never ends, and keeps what follows", '[m]\ntoken = "abc\nport = 80\nname = "x"\n', '[m]\ntoken = <hidden>\nport = 80\nname = "x"\n'],
    ["an assignment inside a quote of several lines", '[m]\nmsg="hi\nDB_PASSWORD=correct horse\n"\n', '[m]\nmsg="hi\nDB_PASSWORD=<hidden>\n"\n'],
    ["a quoted value of several lines", '[m]\ntoken = "abc\ndef"\nport = 80\n', "[m]\ntoken = <hidden>\nport = 80\n"],
    ["a Dockerfile", "FROM x\nENV API_KEY abc def\nENV MODE a\n", "FROM x\nENV API_KEY <hidden>\nENV MODE a\n"],
  ])("hides %s", (_name, before, after) => {
    expect(hideInText(before, [])).toBe(after);
  });

  it("leaves names, references and everything else byte for byte", () => {
    const text = [
      "# a stack",
      "services:",
      "  web: # the site",
      '    image: "x:1"',
      "    secrets: [db_password, api_token]",
      "    environment:",
      "      DB_PASSWORD_FILE: /run/secrets/db_password",
      "      DB_PASSWORD: ${DB_PASSWORD:?set it}",
      "    command: 'a   b'",
      "secrets:",
      "  db_password:",
      "    file: ./db_password.txt",
      "  api_token:",
      "    external: true",
      "",
    ].join("\n");
    expect(hideInText(text, [])).toBe(text);
  });

  it("hides the default of a reference, which is a value", () => {
    expect(hideInText("a:\n  DB_PASSWORD: ${DB_PASSWORD:-hunter2}\n", [])).toBe("a:\n  DB_PASSWORD: <hidden>\n");
  });

  it("is still a file that can be read when a known value stood in the middle of a text", () => {
    expect(parse(hideInText('a:\n  url: "x: known-value-1"\n  b: say known-value-1 # known-value-1\n', ["known-value-1"]))).toEqual({ a: { url: "x: <hidden>", b: "say <hidden>" } });
  });
});

describe("hideInJson", () => {
  it("goes by the name of the field and by the flag in front", () => {
    expect(hideInJson({ user: "ada", password: "plain word", port: 80, args: ["--token", "plain", "--verbose", "yes"], "x.api_key": "abc" }, [])).toEqual({ user: "ada", password: HIDDEN, port: 80, args: ["--token", HIDDEN, "--verbose", "yes"], "x.api_key": HIDDEN });
  });
  it("leaves a reference to a variable", () => {
    expect(hideInJson({ password: "${DB_PASSWORD}" }, [])).toEqual({ password: "${DB_PASSWORD}" });
  });
});
