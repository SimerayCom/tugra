import { iconCacheControl } from "./icon-cache";

describe("iconCacheControl: an icon URL with its current version is kept, any other only briefly", () => {
  const v = "2026-12-20T06:30:00.000Z";
  it("the current version is immutable for a year", () => {
    expect(iconCacheControl(v, v)).toBe("private, max-age=31536000, immutable");
  });
  it("no version, an old one, or an icon with no recorded version: one minute", () => {
    expect(iconCacheControl(undefined, v)).toBe("private, max-age=60");
    expect(iconCacheControl("2026-12-19T00:00:00.000Z", v)).toBe("private, max-age=60");
    expect(iconCacheControl(v, null)).toBe("private, max-age=60");
    expect(iconCacheControl("", null)).toBe("private, max-age=60");
  });
});
