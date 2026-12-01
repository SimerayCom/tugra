import { canonicalTimezone, TimezoneSchema } from "./timezone-schema";

describe("TimezoneSchema", () => {
  it("accepts IANA names and canonicalises their spelling", () => {
    expect(canonicalTimezone("Europe/Istanbul")).toBe("Europe/Istanbul");
    expect(canonicalTimezone("america/new_york")).toBe("America/New_York");
    expect(canonicalTimezone("UTC")).toBe("UTC");
  });

  it("rejects unknown zones, offsets and junk", () => {
    expect(canonicalTimezone("Mars/Olympus")).toBeNull();
    expect(canonicalTimezone("+01:00")).toBeNull();
    expect(canonicalTimezone("")).toBeNull();
    expect(canonicalTimezone("Europe/Istanbul; DROP")).toBeNull();
  });

  it("the schema normalises and rejects", () => {
    expect(TimezoneSchema.parse(" europe/istanbul ")).toBe("Europe/Istanbul");
    expect(TimezoneSchema.safeParse("nope").success).toBe(false);
    expect(TimezoneSchema.safeParse(5).success).toBe(false);
    expect(TimezoneSchema.nullable().parse(null)).toBeNull();
  });
});
