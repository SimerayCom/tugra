import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiZodBody } from "../openapi/openapi";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ObjectMigrationsService } from "./object-migrations.service";
import {
  CreateObjectMigrationSchema,
  ListObjectMigrationsQuerySchema,
  MoveObjectIamSchema,
  PreflightObjectMigrationSchema,
  SetBucketsSchema,
  StartObjectMigrationSchema,
  type CreateObjectMigrationInput,
  type MoveObjectIamInput,
  type PreflightObjectMigrationInput,
  type SetBucketsInput,
  type StartObjectMigrationInput,
} from "./dto";

/**
 * S3 / MinIO object migration (mc mirror run by the TARGET server's agent). Team-scoped in the service: mutations need
 * apps:config on the team that owns the target server; reads need membership. No response ever carries a credential.
 */
@ApiTags("object-migrations")
@ApiSecurity("pat")
@Controller("object-migrations")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class ObjectMigrationsController {
  constructor(private readonly svc: ObjectMigrationsService) {}

  @Post()
  @RequireScopes("write")
  @ApiZodBody(CreateObjectMigrationSchema)
  create(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(CreateObjectMigrationSchema)) body: CreateObjectMigrationInput) {
    return this.svc.create(user.userId, body);
  }

  @Get()
  list(@CurrentUser() user: AuthUser, @Query() query: Record<string, string>) {
    const q = ListObjectMigrationsQuerySchema.safeParse({ teamId: query?.teamId });
    return this.svc.list(user.userId, q.success ? q.data.teamId : undefined);
  }

  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.svc.get(user.userId, id);
  }

  /** Probe both S3 sides + the agent's mc, list and size every bucket. Writes only the migration's own rows. */
  @Post(":id/preflight")
  @HttpCode(200)
  @RequireScopes("write")
  @ApiZodBody(PreflightObjectMigrationSchema, { required: false })
  preflight(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(PreflightObjectMigrationSchema.optional())) body?: PreflightObjectMigrationInput) {
    return body?.keepVersions === undefined ? this.svc.preflight(user.userId, id) : this.svc.preflight(user.userId, id, body);
  }

  @Put(":id/buckets")
  @RequireScopes("write")
  @ApiZodBody(SetBucketsSchema)
  setBuckets(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(SetBucketsSchema)) body: SetBucketsInput) {
    return this.svc.setBuckets(user.userId, id, body);
  }

  /** Seed (live, copies missing keys only) or final (needs the frozen-writes acknowledgement; optional --remove). */
  @Post(":id/start")
  @HttpCode(202)
  @RequireScopes("write")
  @ApiZodBody(StartObjectMigrationSchema)
  start(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(StartObjectMigrationSchema)) body: StartObjectMigrationInput) {
    return this.svc.start(user.userId, id, body);
  }

  /** `mc diff` per selected bucket (keys and sizes), then the content of a random sample of objects. */
  @Post(":id/verify")
  @HttpCode(200)
  @RequireScopes("write")
  verify(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.svc.verify(user.userId, id);
  }

  /** Read EVERY object on both sides and compare its sha256, in the background (after the final pass). */
  @Post(":id/verify-content")
  @HttpCode(202)
  @RequireScopes("write")
  verifyContent(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.svc.verifyContent(user.userId, id);
  }

  /** Apply the exported anonymous policy / lifecycle / tags to the destination buckets (after the data). */
  @Post(":id/carry-config")
  @HttpCode(200)
  @RequireScopes("write")
  carryConfig(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.svc.carryConfig(user.userId, id);
  }

  /** What a move of users, groups, policies and service accounts would carry: names and counts, nothing is changed. */
  @Post(":id/iam/check")
  @HttpCode(200)
  @RequireScopes("write")
  checkIam(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.svc.checkIam(user.userId, id);
  }

  /** Move them to the destination (MinIO-compatible stores, administrator keys). Refuses to overwrite unless asked to. */
  @Post(":id/iam/move")
  @HttpCode(200)
  @RequireScopes("write")
  @ApiZodBody(MoveObjectIamSchema)
  moveIam(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(MoveObjectIamSchema)) body: MoveObjectIamInput) {
    return this.svc.moveIam(user.userId, id, body);
  }

  @Post(":id/cancel")
  @HttpCode(200)
  @RequireScopes("write")
  cancel(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.svc.cancel(user.userId, id);
  }

  @Delete(":id")
  @RequireScopes("write")
  remove(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.svc.remove(user.userId, id);
  }
}
