import { ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { SavedView } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { isScoped, TeamAccessService } from "../common/team-access.service";
import { filterByQuery } from "../common/query-filter";
import type { CreateSavedViewInput } from "./dto";

export interface SavedViewView {
  id: string;
  name: string;
  status: string | null;
  tags: string[];
  teamId: string | null;
  canDelete: boolean;
  createdAt: Date;
}

@Injectable()
export class SavedViewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
  ) {}

  /** A user's own views + every view shared with a team they belong to. */
  async list(userId: string, q?: string): Promise<SavedViewView[]> {
    const permsByTeam = await this.access.permissionsByTeam(userId);
    const views = await this.prisma.savedView.findMany({
      where: { OR: [{ userId }, { teamId: { in: [...permsByTeam.keys()] } }] },
      orderBy: { createdAt: "asc" },
    });
    const mapped = views.map((v) => this.view(v, this.mayDelete(v, userId, permsByTeam)));
    return filterByQuery(mapped, q, (v) => [v.name, v.status, ...v.tags]);
  }

  async create(userId: string, dto: CreateSavedViewInput): Promise<SavedViewView> {
    if (dto.teamId) {
      const member = await this.access.membershipAccess(userId, dto.teamId);
      if (!member) throw new ForbiddenException("not a member of that team");
      if (isScoped(member)) throw new ForbiddenException("a member with chosen projects can save a view only for themselves");
    }
    const v = await this.prisma.savedView.create({
      data: { userId, teamId: dto.teamId ?? null, name: dto.name, status: dto.status ?? null, tags: dto.tags ?? [] },
    });
    return this.view(v, true); // creator can always delete
  }

  async remove(userId: string, id: string): Promise<void> {
    const v = await this.prisma.savedView.findUnique({ where: { id } });
    if (!v) throw new NotFoundException("saved view not found");
    const permsByTeam = await this.access.permissionsByTeam(userId);
    if (!this.mayDelete(v, userId, permsByTeam)) throw new ForbiddenException("cannot delete this view");
    await this.prisma.savedView.delete({ where: { id } });
  }

  /** The creator, or a team admin for shared views, may delete. */
  private mayDelete(v: SavedView, userId: string, permsByTeam: Map<string, Set<string>>): boolean {
    if (v.userId === userId) return true;
    return v.teamId ? (permsByTeam.get(v.teamId)?.has("projects") ?? false) : false;
  }

  private view(v: SavedView, canDelete: boolean): SavedViewView {
    return { id: v.id, name: v.name, status: v.status, tags: v.tags, teamId: v.teamId, canDelete, createdAt: v.createdAt };
  }
}
