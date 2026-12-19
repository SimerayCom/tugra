import { MASK, maskLogText, maskableValues } from "./log-mask";

describe("masking an app's logs for a token that may read logs but not secrets", () => {
  it("hides every known secret value, longest first, wherever it appears", () => {
    const values = maskableValues(["s3cr3t-password", "s3cr3t-password-long", "postgres://app:pw-9f8e7d6c@db:5432/app"]);
    const text = "login with s3cr3t-password-long\nDATABASE_URL=postgres://app:pw-9f8e7d6c@db:5432/app\ns3cr3t-password again";
    const out = maskLogText(text, values);
    expect(out).toBe(`login with ${MASK}\nDATABASE_URL=${MASK}\n${MASK} again`);
  });

  it("does not hide short or obviously public values (a port, a flag), and drops duplicates", () => {
    expect(maskableValues(["3000", "true", "production", "real-secret-1", "real-secret-1", "", "  ", "abcdefg", "12345678"])).toEqual(["real-secret-1"]);
  });

  it("hides credentials in any URL and bearer tokens, even when the value is not a known secret", () => {
    expect(maskLogText("connect redis://default:hunter2xyz@cache:6379 ok", [])).toBe(`connect redis://default:${MASK}@cache:6379 ok`);
    expect(maskLogText("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def", [])).toBe(`Authorization: Bearer ${MASK}`);
    expect(maskLogText("plain line, nothing to hide", [])).toBe("plain line, nothing to hide");
  });

  it("treats a value as text, not a pattern", () => {
    expect(maskLogText("a.b*c+d(e)f a-b-c", maskableValues(["a.b*c+d(e)f"]))).toBe(`${MASK} a-b-c`);
  });
});
