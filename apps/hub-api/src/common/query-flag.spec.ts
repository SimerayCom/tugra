import { queryFlag } from "./query-flag";

describe("queryFlag", () => {
  it("reads 1/true/yes/on in any case as on, everything else as off", () => {
    for (const v of ["1", "true", "TRUE", "yes", "on", " true "]) expect(queryFlag(v)).toBe(true);
    for (const v of [undefined, null, "", "0", "false", "no", "off", "2", "truthy"]) expect(queryFlag(v as never)).toBe(false);
  });
});
