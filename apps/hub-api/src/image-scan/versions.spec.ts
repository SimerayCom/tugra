import { compareApk, compareDpkg, comparePep440, compareSemver } from "./versions";

describe("dpkg version order", () => {
  it.each([
    ["1.0-1", "1.0-1", 0],
    ["1.0", "1.0-0", 0],
    ["0:1.0", "1.0", 0],
    ["1:0.1", "9.9", 1],
    ["1.0~rc1", "1.0", -1],
    ["1.0~~", "1.0~", -1],
    ["1.0a", "1.0", 1],
    ["1.0a", "1.0+", -1],
    ["1.10", "1.9", 1],
    ["1.001", "1.1", 0],
    ["2.36-9+deb12u10", "2.36-9+deb12u11", -1],
    ["3.0.13-1~deb12u1", "3.0.13-1", -1],
    ["5.6.1+really5.4.5-1", "5.6.1-1", 1],
    ["1:1.2.13.dfsg-1", "1:1.2.12+dfsg-2", 1],
    ["20230311", "20230311+deb12u1", -1],
    ["1.99999999999999999998", "1.99999999999999999999", -1],
  ])("%s against %s is %i", (a, b, want) => {
    expect(compareDpkg(a, b)).toBe(want);
    expect(compareDpkg(b, a)).toBe(want === 0 ? 0 : -want);
  });
});

describe("apk version order", () => {
  it.each([
    ["3.3.1-r3", "3.3.1-r3", 0],
    ["3.3.1", "3.3.1-r0", 0],
    ["3.3.1-r3", "3.3.1-r10", -1],
    ["1.2.4", "1.2.4.1", -1],
    ["1.10", "1.9", 1],
    ["1.01", "1.1", -1],
    ["9.6_p1-r0", "9.6-r0", 1],
    ["9.6_p1-r0", "9.6_p2-r0", -1],
    ["2.0_rc1", "2.0", -1],
    ["2.0_alpha2", "2.0_beta1", -1],
    ["2.0_rc1_git20240101", "2.0_rc1", 1],
    ["1.1.1w-r0", "1.1.1v-r9", 1],
    ["1.1.1-r0", "1.1.1a-r0", -1],
    ["1.36.1-r29", "1.37.0-r0", -1],
  ])("%s against %s is %i", (a, b, want) => {
    expect(compareApk(a, b)).toBe(want);
    expect(compareApk(b, a)).toBe(want === 0 ? 0 : -want);
  });

  it("does not guess about a string that is not an apk version", () => {
    expect(compareApk("latest", "1.0")).toBeNull();
    expect(compareApk("1.0", "1.0; rm -rf /")).toBeNull();
  });
});

describe("semver order", () => {
  it.each([
    ["1.2.3", "1.2.3", 0],
    ["1.2.3+build.5", "1.2.3", 0],
    ["0", "0.0.0", 0],
    ["1.10.0", "1.9.9", 1],
    ["1.0.0-alpha", "1.0.0-alpha.1", -1],
    ["1.0.0-alpha.1", "1.0.0-alpha.beta", -1],
    ["1.0.0-beta.2", "1.0.0-beta.11", -1],
    ["1.0.0-rc.1", "1.0.0", -1],
  ])("%s against %s is %i", (a, b, want) => {
    expect(compareSemver(a, b)).toBe(want);
    expect(compareSemver(b, a)).toBe(want === 0 ? 0 : -want);
  });
  it("does not guess at something else", () => expect(compareSemver("latest", "1.0.0")).toBeNull());
});

describe("PEP 440 order", () => {
  it.each([
    ["1.0", "1.0.0", 0],
    ["2.0.1+cu118", "2.0.1", 0],
    ["1.0-1", "1.0.post1", 0],
    ["1.0RC1", "1.0rc1", 0],
    ["1!0.1", "9.9", 1],
    ["1.0.dev1", "1.0a1", -1],
    ["1.0a2", "1.0b1", -1],
    ["1.0a1.dev1", "1.0a1", -1],
    ["1.0rc1", "1.0", -1],
    ["1.0", "1.0.post1", -1],
    ["1.0.post1.dev1", "1.0.post1", -1],
    ["2.10", "2.9", 1],
  ])("%s against %s is %i", (a, b, want) => {
    expect(comparePep440(a, b)).toBe(want);
    expect(comparePep440(b, a)).toBe(want === 0 ? 0 : -want);
  });
  it("does not guess at something else", () => expect(comparePep440("unknown", "1.0")).toBeNull());
});
