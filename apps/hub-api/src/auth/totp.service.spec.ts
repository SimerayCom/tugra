import { authenticator } from "otplib";
import { TotpService } from "./totp.service";

describe("TotpService", () => {
  const svc = new TotpService();

  it("verifies a valid current token", () => {
    const secret = svc.generateSecret();
    const token = authenticator.generate(secret);
    expect(svc.verify(token, secret)).toBe(true);
  });

  it("rejects a wrong token", () => {
    const secret = svc.generateSecret();
    expect(svc.verify("000000", secret)).toBe(false);
  });

  it("matchStep returns the time-step of the code: current, and the neighbours through the +-1 window", () => {
    const secret = svc.generateSecret();
    const nowStep = Math.floor(Date.now() / 1000 / 30);
    const at = (offsetMs: number) => authenticator.clone({ epoch: Date.now() + offsetMs }).generate(secret);
    expect(svc.matchStep(at(0), secret)).toBe(nowStep);
    expect(svc.matchStep(at(-30_000), secret)).toBe(nowStep - 1);
    expect(svc.matchStep(at(30_000), secret)).toBe(nowStep + 1);
    expect(svc.matchStep(at(-90_000), secret)).toBeNull(); // outside the window
  });

  it("one clock reading drives both the check and the counter (a 30 s boundary between the reads cannot split them)", () => {
    const secret = svc.generateSecret();
    const stepMs = 30_000;
    const boundary = 60_000_000 * stepMs; // a step boundary
    const justBefore = boundary - 5; // the last milliseconds of step N-1
    const code = authenticator.clone({ epoch: justBefore }).generate(secret);
    // The clock reads "just before the boundary" for the first n reads and "just after" for every later one, for every n:
    // wherever the boundary falls between the verifier's reads, a code of step N-1 must be reported as step N-1. (With two
    // separate reads - the check and the counter - some n yields step N: one code, two counters, two monotonic claims.)
    for (let n = 0; n <= 12; n++) {
      let reads = 0;
      const spy = jest.spyOn(Date, "now").mockImplementation(() => (reads++ < n ? justBefore : boundary + 5));
      try {
        expect(`n=${n}:${svc.matchStep(code, secret)}`).toBe(`n=${n}:${boundary / stepMs - 1}`);
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("matchStep with an explicit clock reading", () => {
    const secret = svc.generateSecret();
    const t = 1_800_000_000_000;
    const code = authenticator.clone({ epoch: t }).generate(secret);
    expect(svc.matchStep(code, secret, t)).toBe(Math.floor(t / 30_000));
    expect(svc.matchStep(code, secret, t + 90_000)).toBeNull();
  });

  it("normalizes to ASCII digits: spaces are dropped, every other spelling is refused", () => {
    const secret = svc.generateSecret();
    const code = authenticator.generate(secret);
    expect(svc.normalizeCode(`${code.slice(0, 3)} ${code.slice(3)}`)).toBe(code);
    expect(svc.verify(`${code.slice(0, 3)} ${code.slice(3)}`, secret)).toBe(true);
    const fullWidth = [...code].map((d) => String.fromCharCode(0xff10 + Number(d))).join("");
    const arabicIndic = [...code].map((d) => String.fromCharCode(0x0660 + Number(d))).join("");
    for (const bad of [fullWidth, arabicIndic, `${code}\n`, `+${code.slice(1)}`, `${code}0`, code.slice(1), "١٢٣٤٥٦", "1e5", "0x1234", "", 123456 as unknown as string]) {
      expect(svc.verify(bad, secret)).toBe(false);
      expect(svc.matchStep(bad, secret)).toBeNull();
    }
  });

  it("builds an otpauth key uri with the issuer", () => {
    const uri = svc.keyUri("user@example.com", svc.generateSecret());
    expect(uri).toContain("otpauth://totp/");
    expect(uri).toContain("Tugra");
  });
});
