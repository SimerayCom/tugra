import { describe, expect, it } from "vitest";
import { allowlistToSave } from "./ip-allowlist";

describe("allowlistToSave", () => {
  it("puts the Cloudflare entry first when the lock is on", () => {
    expect(allowlistToSave(true, "203.0.113.7\n\n 198.51.100.0/24 ")).toEqual(["cloudflare", "203.0.113.7", "198.51.100.0/24"]);
    expect(allowlistToSave(true, "")).toEqual(["cloudflare"]);
  });
  it("saves only the typed lines when the lock is off", () => {
    expect(allowlistToSave(false, "203.0.113.7\n")).toEqual(["203.0.113.7"]);
    expect(allowlistToSave(false, "")).toEqual([]);
  });
  it("treats a typed cloudflare line as the lock and saves it once", () => {
    expect(allowlistToSave(false, "cloudflare\n203.0.113.7")).toEqual(["cloudflare", "203.0.113.7"]);
    expect(allowlistToSave(true, "cloudflare\ncloudflare")).toEqual(["cloudflare"]);
  });
});
