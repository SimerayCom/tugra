import { BadRequestException } from "@nestjs/common";
import { assertDestinationUsable } from "./destination-use";

const world = (destTeam: string | null, perms: Record<string, string[]>) => ({
  prisma: { backupDestination: { findUnique: jest.fn().mockResolvedValue(destTeam ? { teamId: destTeam } : null) } } as never,
  access: { membershipPermissions: jest.fn(async (_u: string, t: string) => (perms[t] ? new Set(perms[t]) : null)) } as never,
});

describe("assertDestinationUsable", () => {
  it("a destination of the resource's own team is usable", async () => {
    const w = world("A", {});
    await expect(assertDestinationUsable(w.prisma, w.access, "u", "d", "A")).resolves.toBeUndefined();
  });
  it("another team's destination is usable when the caller manages that team", async () => {
    const w = world("B", { B: ["integrations", "backups"] });
    await expect(assertDestinationUsable(w.prisma, w.access, "u", "d", "A")).resolves.toBeUndefined();
  });
  it("another team's destination is refused without its integrations permission, or without membership", async () => {
    for (const perms of [{ B: ["backups", "databases"] }, {}] as Record<string, string[]>[]) {
      const w = world("B", perms);
      await expect(assertDestinationUsable(w.prisma, w.access, "u", "d", "A")).rejects.toBeInstanceOf(BadRequestException);
    }
  });
  it("an unknown destination is refused", async () => {
    const w = world(null, {});
    await expect(assertDestinationUsable(w.prisma, w.access, "u", "d", "A")).rejects.toBeInstanceOf(BadRequestException);
  });
});
