import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { ApiZodBody } from "../openapi/openapi";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ObjectBackupsService } from "./object-backups.service";
import {
  CreateObjectBackupSchema,
  ListObjectBackupsQuerySchema,
  RestoreObjectBackupSchema,
  UpdateObjectBackupSchema,
  type CreateObjectBackupInput,
  type RestoreObjectBackupInput,
  type UpdateObjectBackupInput,
} from "./dto";

const SourceBucketsSchema = z.object({
  appId: z.string().min(1),
  sourcePort: z.number().int().min(1).max(65535).default(9000),
  sourceService: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/)
    .nullable()
    .optional(),
});
type SourceBucketsInput = z.infer<typeof SourceBucketsSchema>;

/**
 * Permanent object-storage backups (incremental, client-side encrypted, copied by the SOURCE server's agent). Team-scoped in the
 * service: reads need membership, every mutation needs `backups` on the policy's team. No response carries a credential.
 */
@ApiTags("object-backups")
@ApiSecurity("pat")
@Controller("object-backups")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class ObjectBackupsController {
  constructor(private readonly svc: ObjectBackupsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query() query: Record<string, string>) {
    const q = ListObjectBackupsQuerySchema.safeParse({ teamId: query?.teamId });
    return this.svc.list(user.userId, q.success ? q.data.teamId : undefined);
  }

  /** MinIO apps a policy can be created for (names only). */
  @Get("sources")
  sources(@CurrentUser() user: AuthUser, @Query() query: Record<string, string>) {
    const q = ListObjectBackupsQuerySchema.safeParse({ teamId: query?.teamId });
    return this.svc.candidates(user.userId, q.success ? q.data.teamId : undefined);
  }

  /** List the buckets of an app's MinIO (a short probe on the app's server; nothing is stored). */
  @Post("sources/buckets")
  @HttpCode(200)
  @RequireScopes("write")
  @ApiZodBody(SourceBucketsSchema)
  sourceBuckets(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(SourceBucketsSchema)) body: SourceBucketsInput) {
    return this.svc.sourceBuckets(user.userId, body.appId, body.sourcePort, body.sourceService ?? null);
  }

  @Post()
  @RequireScopes("write")
  @ApiZodBody(CreateObjectBackupSchema)
  create(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(CreateObjectBackupSchema)) body: CreateObjectBackupInput) {
    return this.svc.create(user.userId, body);
  }

  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.svc.get(user.userId, id);
  }

  @Put(":id")
  @RequireScopes("write")
  @ApiZodBody(UpdateObjectBackupSchema)
  update(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(UpdateObjectBackupSchema)) body: UpdateObjectBackupInput) {
    return this.svc.update(user.userId, id, body);
  }

  @Delete(":id")
  @HttpCode(200)
  @RequireScopes("write")
  async remove(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.svc.remove(user.userId, id);
    return { ok: true };
  }

  /** Start a backup run now (detached on the source server; poll the run). */
  @Post(":id/run")
  @HttpCode(202)
  @RequireScopes("write")
  run(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.svc.runNow(user.userId, id);
  }

  @Get(":id/runs")
  runs(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.svc.listRuns(user.userId, id);
  }

  @Get(":id/runs/:runId")
  getRun(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("runId") runId: string) {
    return this.svc.getRun(user.userId, id, runId);
  }

  /** Restore one backed-up bucket (or a prefix) into a bucket of the same MinIO; never overwrites without `overwrite: true`. */
  @Post(":id/restore")
  @HttpCode(202)
  @RequireScopes("write")
  @ApiZodBody(RestoreObjectBackupSchema)
  restore(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(RestoreObjectBackupSchema)) body: RestoreObjectBackupInput) {
    return this.svc.restore(user.userId, id, body);
  }
}
