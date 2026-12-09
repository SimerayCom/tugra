import { envFingerprint, sameEnv } from "./project-move-env";

describe("envFingerprint: the variables of an app by NAME and count, never by value", () => {
  it("counts the distinct names and hashes the sorted set (order and duplicates do not matter)", () => {
    const a = envFingerprint(["B", "A", "C", "A"]);
    expect(a.count).toBe(3);
    expect(envFingerprint(["C", "A", "B"])).toEqual(a);
    expect(a.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("a different set of names or a different count is not the same environment", () => {
    expect(sameEnv(envFingerprint(["A", "B"]), envFingerprint(["A", "B"]))).toBe(true);
    expect(sameEnv(envFingerprint(["A", "B"]), envFingerprint(["A"]))).toBe(false);
    expect(sameEnv(envFingerprint(["A", "B"]), envFingerprint(["A", "C"]))).toBe(false);
  });

  it("an empty environment is a valid one", () => {
    expect(envFingerprint([])).toMatchObject({ count: 0 });
    expect(sameEnv(envFingerprint([]), envFingerprint([]))).toBe(true);
  });

  it("the stored print holds no name", () => {
    expect(JSON.stringify(envFingerprint(["SECRET_TOKEN_NAME"]))).not.toContain("SECRET_TOKEN_NAME");
  });
});
