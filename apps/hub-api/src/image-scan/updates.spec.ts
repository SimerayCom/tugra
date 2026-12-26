import { newerRelease } from "./eol";
import { updatesOf, type LibraryFinding } from "./updates";

const finding = (over: Partial<LibraryFinding>): LibraryFinding => ({ id: "CVE-2025-1", severity: "high", score: null, estimated: false, pkg: "a", version: "1.2.0", fixed: "1.2.5", kind: "npm", root: "/app", tool: false, ...over });

describe("updatesOf", () => {
  it("names the one version that closes every fixed issue of a library", () => {
    const u = updatesOf([finding({}), finding({ id: "CVE-2025-2", severity: "critical", fixed: "1.10.0" }), finding({ id: "CVE-2025-3", severity: "low", fixed: "1.9.0" }), finding({ id: "CVE-2025-4", fixed: null })]);
    expect(u).toEqual([{ kind: "npm", pkg: "a", from: "1.2.0", to: "1.10.0", fixes: 3, critical: 1, high: 1, major: false, root: "/app", tool: false }]);
  });

  it("says when the step may break something: the first number that is not zero", () => {
    const major = (version: string, fixed: string) => updatesOf([finding({ version, fixed })])[0]!.major;
    expect([major("1.2.0", "2.0.0"), major("0.2.1", "0.3.0"), major("0.2.1", "0.2.9"), major("4.1.0", "4.17.21")]).toEqual([true, true, false, false]);
  });

  it("puts the app's own libraries before those of npm itself, the most serious first, and suggests no version for a harmful package", () => {
    const u = updatesOf([
      finding({ pkg: "tar", severity: "critical", tool: true }),
      finding({ pkg: "low", severity: "low" }),
      finding({ pkg: "bad", severity: "critical" }),
      finding({ pkg: "worm", id: "MAL-2025-1", severity: "critical", fixed: "2.0.0" }),
    ]);
    expect(u.map((x) => x.pkg)).toEqual(["bad", "low", "tar"]);
  });
});

describe("newerRelease", () => {
  it("names the newest release of the same distribution, and nothing for the newest or an unknown one", () => {
    expect(newerRelease("Debian:11")).toBe("13");
    expect(newerRelease("Alpine:v3.20")).toBe("3.25");
    expect(newerRelease("Alpine:v3.25")).toBeNull();
    expect(newerRelease("Debian:99")).toBeNull();
  });
});
