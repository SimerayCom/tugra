import { changedValues, EnvWriteError, maskedMatch, maskLine, mergeEnvWrite, visibleEnv, writeOnlyMask } from "./write-only";

const stored = { env: { URL: "https://x", DB_PASSWORD: "hidden-pw-1", PORT: "3000" }, writeOnly: ["DB_PASSWORD"] };

describe("mergeEnvWrite", () => {
  it("an older client that sends back everything it saw does not delete the write-only variable", () => {
    const seen = visibleEnv(stored.env, stored.writeOnly).env;
    expect(seen).toEqual({ URL: "https://x", PORT: "3000" });
    const r = mergeEnvWrite(stored, { env: { ...seen, PORT: "4000" } });
    expect(r).toEqual({ env: { URL: "https://x", DB_PASSWORD: "hidden-pw-1", PORT: "4000" }, writeOnly: ["DB_PASSWORD"], kept: ["DB_PASSWORD"] });
    expect(Object.keys(r.env)).toEqual(Object.keys(stored.env)); // and nothing moves
  });

  it("a readable variable that is left out is deleted, as always", () => {
    expect(mergeEnvWrite(stored, { env: { URL: "https://x" } }).env).toEqual({ URL: "https://x", DB_PASSWORD: "hidden-pw-1" });
    expect(mergeEnvWrite(stored, { env: {} }).env).toEqual({ DB_PASSWORD: "hidden-pw-1" });
  });

  it("only `remove` deletes a write-only variable, and a name cannot be set and removed at once", () => {
    expect(mergeEnvWrite(stored, { env: { URL: "u" }, remove: ["DB_PASSWORD"] })).toEqual({ env: { URL: "u" }, writeOnly: [], kept: [] });
    expect(() => mergeEnvWrite(stored, { env: { URL: "u" }, remove: ["URL"] })).toThrow(EnvWriteError);
    expect(mergeEnvWrite(stored, { env: { URL: "u" }, remove: ["NOT_THERE"] }).writeOnly).toEqual(["DB_PASSWORD"]);
  });

  it("a new value keeps the mark unless the caller says otherwise", () => {
    expect(mergeEnvWrite(stored, { env: { DB_PASSWORD: "new" } })).toMatchObject({ env: { DB_PASSWORD: "new" }, writeOnly: ["DB_PASSWORD"], kept: [] });
    expect(mergeEnvWrite(stored, { env: { DB_PASSWORD: "new" }, writeOnly: [] })).toMatchObject({ env: { DB_PASSWORD: "new" }, writeOnly: [] });
  });

  it("the stored value never becomes readable: taking the mark away without a new value does nothing", () => {
    expect(mergeEnvWrite(stored, { env: { URL: "u" }, writeOnly: [] })).toMatchObject({ writeOnly: ["DB_PASSWORD"], kept: ["DB_PASSWORD"] });
  });

  it("marks a variable that is sent, and refuses a name it cannot place", () => {
    expect(mergeEnvWrite(stored, { env: { URL: "u", KEY: "k" }, writeOnly: ["KEY", "DB_PASSWORD"] }).writeOnly).toEqual(["DB_PASSWORD", "KEY"]);
    expect(() => mergeEnvWrite(stored, { env: { URL: "u" }, writeOnly: ["TYPO"] })).toThrow(/TYPO is marked write-only but is not in the environment/);
  });

  it("names that exist on every object are ordinary names here", () => {
    const r = mergeEnvWrite({ env: { constructor: "a" }, writeOnly: ["constructor"] }, { env: {} });
    expect(r.env).toEqual({ constructor: "a" });
    expect(mergeEnvWrite({ env: {}, writeOnly: ["toString"] }, { env: {} })).toEqual({ env: {}, writeOnly: [], kept: [] });
  });
});

describe("changedValues", () => {
  it("names what is new or different and what is gone", () => {
    expect(changedValues({ A: "1", B: "2", C: "3" }, { A: "1", B: "x", D: "4" })).toEqual({ changed: ["B", "D"], gone: ["C"] });
  });
});

describe("hiding write-only values in log text", () => {
  it("there is nothing to hide without such a value", () => {
    expect(writeOnlyMask([])).toBeNull();
    expect(writeOnlyMask(["abc"])).toBeNull(); // too short to tell from ordinary text
  });

  it("hides the value and the password of a URL", () => {
    const hide = writeOnlyMask(["postgres://app:pw-in-url-9@db/shop"])!;
    expect(maskLine("login pw-in-url-9 refused", hide)).toBe("login •••• refused");
  });

  it("a cut line loses the end a value could have started in", () => {
    const hide = writeOnlyMask(["secret-value-123"])!;
    const line = maskLine(`token=secret-val ...[line truncated, 9000 bytes]`, hide);
    expect(line).not.toContain("secret-val");
    expect(line).toContain("...[line truncated");
  });

  it("a search that only matches inside a hidden value finds nothing", () => {
    const hide = writeOnlyMask(["secret-value-123"])!;
    expect(maskedMatch("using secret-value-123", hide, "value-123")).toBeNull();
    expect(maskedMatch("using secret-value-123", hide, "USING")).toBe("using ••••");
    expect(maskedMatch("plain", hide, "")).toBe("plain");
  });
});
