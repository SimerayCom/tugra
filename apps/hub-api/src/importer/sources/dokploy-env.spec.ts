import { classifyDokployEnv, dokployEnvReport, parseDokployEnv, resolveDokployEnv } from "./dokploy-env";

const kv = (blob: string): Record<string, string> => Object.fromEntries(parseDokployEnv(blob).map((e) => [e.key, e.value]));

describe("parseDokployEnv: the value the source container really got", () => {
  it("cuts an unquoted value at the first #, keeps a # inside quotes", () => {
    expect(kv("A=plain # note\nB=ab#cd\nC=\"ab#cd\"\nD='x # y' # note")).toEqual({ A: "plain", B: "ab", C: "ab#cd", D: "x # y" });
  });
  it("expands \\n and \\r in double quotes only", () => {
    expect(kv('A="l1\\nl2\\r"\nB=\'l1\\nl2\'\nC=l1\\nl2\nD=`l1\\nl2`')).toEqual({ A: "l1\nl2\r", B: "l1\\nl2", C: "l1\\nl2", D: "l1\\nl2" });
  });
  it("reads escaped quotes, a quote inside a value, backticks and `KEY: value`", () => {
    expect(kv('A="say \\"hi\\""\nB=it\'s\nC=`a"b\'c`\nD: yaml\nexport E=1\nF="a"b"')).toEqual({ A: 'say \\"hi\\"', B: "it's", C: "a\"b'c", D: "yaml", E: "1", F: 'a"b' });
  });
  it("keeps a multi-line quoted value as ONE entry and treats CRLF as LF", () => {
    expect(parseDokployEnv('PK="-----BEGIN\r\nzzQQ11==\r\nEND"\r\nA=1')).toEqual([{ key: "PK", value: "-----BEGIN\nzzQQ11==\nEND" }, { key: "A", value: "1" }]);
  });
  it("takes a quoted value that starts on a later line, and marks what follows when that quote is never closed", () => {
    expect(parseDokployEnv('A=\n"x\ny"\nB=1')).toEqual([{ key: "A", value: "x\ny" }, { key: "B", value: "1" }]);
    expect(parseDokployEnv('A=\n\n  \'z\' # c\nB=1')).toEqual([{ key: "A", value: "z" }, { key: "B", value: "1" }]);
    expect(parseDokployEnv('PK=\n"-----BEGIN\nzzQQ=1')).toEqual([{ key: "PK", value: "" }, { key: "zzQQ", value: "1", fragment: true }]);
  });
  it("an empty value is a value; blanks, comments and junk are not entries", () => {
    expect(kv("\n# c\nA=\nB=\"\"\njunk line\n=nokey\nC=1")).toEqual({ A: "", B: "", C: "1" });
  });
  it("marks what follows an unclosed quote, so a fragment of a broken multi-line secret never becomes a reported name", () => {
    const blob = 'PK="-----BEGIN\nzz-QQ11==\nOK=1';
    expect(parseDokployEnv(blob).filter((e) => e.fragment).map((e) => e.key)).toEqual(["zz-QQ11", "OK"]);
    expect(JSON.stringify(dokployEnvReport([blob], {}))).not.toContain("QQ11");
  });
});

describe("resolveDokployEnv: ${{…}} the way Dokploy resolves it at deploy time", () => {
  const scopes = { project: "HOST=db.internal\nPW='p$&#w'\nVIA=${{environment.REGION}}", environment: "REGION=eu\nHOST=env-host" };

  it("expands project, environment and self references inside a value, several per value", () => {
    const r = resolveDokployEnv("U=app\nURL=postgres://${{U}}:${{project.PW}}@${{project.HOST}}/${{environment.REGION}}\nH=${{environment.HOST}}", scopes);
    expect(r.values).toEqual({ U: "app", URL: "postgres://app:p$&#w@db.internal/eu", H: "env-host" });
    expect(r.unresolved).toEqual([]);
  });
  it("expands in Dokploy's order: a project value may itself name an environment value", () => {
    expect(resolveDokployEnv("A=${{project.VIA}}", scopes).values).toEqual({ A: "eu" });
  });
  it("a self reference reads the RAW value once: a value still holding a reference is not deployed as literal text", () => {
    const r = resolveDokployEnv("A=1\nB=${{A}}\nC=${{B}}", scopes);
    expect(r.values).toEqual({ A: "1", B: "1" });
    expect(r.unresolved).toEqual([{ key: "C", why: "reference" }]);
  });
  it("a missing name, an absent scope, a vault reference and ciphertext are unresolved, each with its reason", () => {
    const r = resolveDokployEnv("A=${{project.NOPE}}\nB=${{vault.p.path:K}}\nC=enc:v1:abc\nD=x-${{NOPE}}\nOK=1", {});
    expect(r.values).toEqual({ OK: "1" });
    expect(r.unresolved).toEqual([{ key: "A", why: "reference" }, { key: "B", why: "vault" }, { key: "C", why: "encrypted" }, { key: "D", why: "reference" }]);
  });
  it("a reference that lands on a vault value or on ciphertext in the shared scope is unresolved too", () => {
    const r = resolveDokployEnv("A=${{project.V}}\nB=${{environment.E}}", { project: "V=${{vault.p.x:K}}", environment: "E=enc:v1:zz" });
    expect(r.values).toEqual({});
    expect(r.unresolved).toEqual([{ key: "A", why: "vault" }, { key: "B", why: "encrypted" }]);
  });
  it("never resolves an Object.prototype member and reports a reserved name as invalid", () => {
    const r = resolveDokployEnv("A=${{project.constructor}}\nB=${{toString}}\n__proto__=x\nmy-app.key=1", { project: "X=1" });
    expect(r.values).toEqual({ "my-app.key": "1" });
    expect(r.unresolved.map((u) => u.key)).toEqual(["A", "B"]);
    expect(r.invalidKeys).toEqual(["__proto__"]);
  });
  it("the last duplicate wins and is resolved once", () => {
    expect(resolveDokployEnv("A=${{project.NOPE}}\nA=2", scopes)).toMatchObject({ values: { A: "2" }, unresolved: [] });
  });
});

describe("classifyDokployEnv / dokployEnvReport", () => {
  it("a runtime value wins over the build argument of the same name; the key keeps the build flag", () => {
    const r = classifyDokployEnv(["MODE=production\nX=1", "MODE=build\nARG=${{project.A}}"], { project: "A=a" });
    expect(r.values).toEqual({ MODE: "production", X: "1", ARG: "a" });
    expect([...r.buildKeys].sort()).toEqual(["ARG", "MODE"]);
  });
  it("the report carries sorted names and reason codes, never a value", () => {
    const rep = dokployEnvReport(["Z=${{project.NOPE}}-SENTINEL\nB=${{vault.x.y:K}}\nA=SENTINEL\n__proto__=SENTINEL"], { project: "P=SENTINEL" });
    expect(rep).toEqual({ total: 4, previewSkipped: 0, unresolved: [{ key: "B", reason: "NO_VALUE" }, { key: "Z", reason: "SHARED_UNEXPANDED" }], invalidKeys: ["__proto__"], tokenReadOnly: false });
    expect(JSON.stringify(rep)).not.toContain("SENTINEL");
  });
});
