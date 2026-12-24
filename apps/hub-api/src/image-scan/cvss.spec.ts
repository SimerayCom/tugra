import { cvss3Score, rate, severityOfScore } from "./cvss";

describe("cvss", () => {
  // scores as published by NVD for these vectors
  it.each([
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H", 10],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", 9.8],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H", 7.5],
    ["CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:H/A:H", 8.1],
    ["CVSS:3.1/AV:L/AC:L/PR:N/UI:R/S:U/C:N/I:N/A:H", 5.5],
    ["CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:L/A:N", 3.7],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N", 6.1],
    ["CVSS:3.0/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H", 7.8],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N", 0],
  ])("%s scores %d", (vector, want) => {
    expect(cvss3Score(vector)).toBe(want);
  });

  it("refuses a vector with a missing or unknown metric instead of scoring it low", () => {
    expect(cvss3Score("CVSS:3.1/AV:N/AC:L")).toBeNull();
    expect(cvss3Score("CVSS:3.1/AV:X/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H")).toBeNull();
    expect(rate([{ type: "CVSS_V3", score: "nonsense" }])).toEqual({ severity: "unknown", score: null, estimated: false });
    expect(rate(undefined).severity).toBe("unknown");
  });

  it("maps scores to the published levels", () => {
    expect([9, 8.9, 6.9, 3.9].map(severityOfScore)).toEqual(["critical", "high", "medium", "low"]);
  });

  it("estimates a record that has only a v4 vector, and prefers v3 when both are there", () => {
    const v4 = { type: "CVSS_V4", score: "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N" };
    expect(rate([v4])).toEqual({ severity: "critical", score: null, estimated: true });
    expect(rate([v4, { type: "CVSS_V3", score: "CVSS:3.1/AV:L/AC:L/PR:N/UI:R/S:U/C:N/I:N/A:H" }])).toEqual({ severity: "medium", score: 5.5, estimated: false });
  });
});
