import { FleetPatchApplySchema, FleetPatchWindowSchema, PatchApplyBodySchema, PatchApplySchema } from "./dto";

describe("patch apply DTOs", () => {
  it("scope defaults to the full update, so existing API callers are unchanged", () => {
    expect(PatchApplySchema.parse({})).toEqual({ scope: "all" });
    expect(FleetPatchApplySchema.parse({ serverIds: ["s1"] })).toEqual({ serverIds: ["s1"], scope: "all" });
  });

  it("a POST without a body is the full update", () => {
    expect(PatchApplyBodySchema.parse(undefined)).toEqual({ scope: "all" });
    expect(PatchApplyBodySchema.parse({ scope: "except-engine" })).toEqual({ scope: "except-engine" });
  });

  it("accepts except-engine and rejects anything else", () => {
    expect(PatchApplySchema.parse({ scope: "except-engine" })).toEqual({ scope: "except-engine" });
    expect(FleetPatchApplySchema.parse({ serverIds: ["s1"], scope: "except-engine" }).scope).toBe("except-engine");
    expect(PatchApplySchema.safeParse({ scope: "everything" }).success).toBe(false);
    expect(FleetPatchApplySchema.safeParse({ serverIds: ["s1"], scope: "docker-ce; reboot" }).success).toBe(false);
  });
});

describe("FleetPatchWindowSchema", () => {
  it("needs an hour to turn the window on, none to turn it off, and never takes the consent to restart", () => {
    expect(FleetPatchWindowSchema.safeParse({ serverIds: ["s1"], enabled: true, hour: 0 }).success).toBe(true);
    expect(FleetPatchWindowSchema.safeParse({ serverIds: ["s1"], enabled: false }).success).toBe(true);
    expect(FleetPatchWindowSchema.safeParse({ serverIds: ["s1"], enabled: true }).success).toBe(false);
    expect(FleetPatchWindowSchema.safeParse({ serverIds: ["s1"], enabled: true, hour: 24 }).success).toBe(false);
    expect(FleetPatchWindowSchema.safeParse({ serverIds: [], enabled: false }).success).toBe(false);
    expect(FleetPatchWindowSchema.safeParse({ serverIds: ["s1"], enabled: true, hour: 3, reboot: true }).success).toBe(false);
  });
});
