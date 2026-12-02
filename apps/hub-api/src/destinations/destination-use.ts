import { BadRequestException } from "@nestjs/common";
import type { PrismaService } from "../prisma/prisma.service";
import type { TeamAccessService } from "../common/team-access.service";

/**
 * May `userId` store `teamId`'s backups in this destination? Yes when the destination belongs to that team, or when the user may
 * manage the destination's own team ("integrations": the permission that edits its credentials). A destination of a team the user
 * cannot manage is reported as not found, never named.
 */
export async function assertDestinationUsable(
  prisma: Pick<PrismaService, "backupDestination">,
  access: Pick<TeamAccessService, "membershipPermissions">,
  userId: string,
  destinationId: string,
  teamId: string,
): Promise<void> {
  const dest = await prisma.backupDestination.findUnique({ where: { id: destinationId }, select: { teamId: true } });
  if (dest && dest.teamId === teamId) return;
  const perms = dest ? await access.membershipPermissions(userId, dest.teamId) : null;
  if (!perms?.has("integrations")) throw new BadRequestException("backup destination not found in this team");
}
