import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { ApiQuery, ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { AuthUser } from "../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { KINDS } from "./core/sample";
import { STATUSES } from "./core/state";
import {
  CreateErrorSourceSchema, ErrorGroupDetailSchema, ErrorGroupListSchema, ErrorSourceListSchema, ErrorSourceSchema, ForgetPersonResultSchema, ForgetPersonSchema, UpdateErrorGroupSchema, UpdateErrorSourceSchema, type CreateErrorSourceInput,
  type ForgetPersonInput, type UpdateErrorGroupInput, type UpdateErrorSourceInput,
} from "./dto";
import { ErrorsService } from "./errors.service";

const SORTS = ["last", "first", "count"] as const;
const oneOf = <T extends string>(all: readonly T[], v: string | undefined): T | undefined => all.find((x) => x === v);

/** Errors of apps, grouped. Reading them takes what an app's logs take: a stack trace says as much. */
@ApiTags("errors")
@ApiSecurity("pat")
@Controller("errors")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class ErrorsController {
  constructor(private readonly errors: ErrorsService) {}

  @Get("sources")
  @RequireScopes("read:logs")
  @ApiZodResponse(ErrorSourceListSchema)
  sources(@CurrentUser() user: AuthUser) {
    return this.errors.sources(user.userId);
  }

  /** Connects an app that a service collects errors for. The first read follows within a minute. */
  @Post("sources")
  @ApiZodBody(CreateErrorSourceSchema)
  @ApiZodResponse(ErrorSourceSchema, { status: 201 })
  create(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(CreateErrorSourceSchema)) body: CreateErrorSourceInput) {
    return this.errors.create(user.userId, body);
  }

  @Patch("sources/:id")
  @ApiZodBody(UpdateErrorSourceSchema)
  @ApiZodResponse(ErrorSourceSchema)
  update(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(UpdateErrorSourceSchema)) body: UpdateErrorSourceInput) {
    return this.errors.update(user.userId, id, body);
  }

  /** Deletes the source with all its errors. */
  @Delete("sources/:id")
  @HttpCode(204)
  remove(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.errors.remove(user.userId, id);
  }

  @Post("sources/:id/check")
  @HttpCode(200)
  @ApiZodResponse(ErrorSourceSchema)
  check(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.errors.check(user.userId, id);
  }

  /** Deletes the examples one person left; the numbers stay. Older backups of the hub may still hold them. */
  @Post("sources/:id/forget")
  @HttpCode(200)
  @RequireScopes("admin") // cannot be undone
  @ApiZodBody(ForgetPersonSchema)
  @ApiZodResponse(ForgetPersonResultSchema)
  forget(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(ForgetPersonSchema)) body: ForgetPersonInput) {
    return this.errors.forget(user.userId, id, body.person);
  }

  @Get("groups")
  @RequireScopes("read:logs")
  @ApiQuery({ name: "sourceId", required: false })
  @ApiQuery({ name: "teamId", required: false })
  @ApiQuery({ name: "status", required: false, enum: STATUSES })
  @ApiQuery({ name: "kind", required: false, enum: KINDS })
  @ApiQuery({ name: "q", required: false })
  @ApiQuery({ name: "sort", required: false, enum: SORTS })
  @ApiQuery({ name: "after", required: false, description: "`next` of the page before" })
  @ApiZodResponse(ErrorGroupListSchema)
  groups(@CurrentUser() user: AuthUser, @Query("sourceId") sourceId?: string, @Query("status") status?: string, @Query("kind") kind?: string, @Query("q") q?: string, @Query("sort") sort?: string, @Query("after") after?: string, @Query("teamId") teamId?: string) {
    return this.errors.groups(user.userId, { sourceId: sourceId || undefined, teamId: teamId || undefined, status: oneOf(STATUSES, status), kind: oneOf(KINDS, kind), q: q?.trim().slice(0, 200) || undefined, sort: oneOf(SORTS, sort) ?? "last", after: after || undefined });
  }

  @Get("groups/:id")
  @RequireScopes("read:logs")
  @ApiZodResponse(ErrorGroupDetailSchema)
  group(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.errors.detail(user.userId, id);
  }

  @Patch("groups/:id")
  @RequireScopes("write", "read:logs") // the answer holds the stack traces
  @ApiZodBody(UpdateErrorGroupSchema)
  @ApiZodResponse(ErrorGroupDetailSchema)
  setStatus(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(UpdateErrorGroupSchema)) body: UpdateErrorGroupInput) {
    return this.errors.setStatus(user.userId, id, body);
  }

  /** Somebody takes the error: nobody else is told about it until it is resolved and comes back. */
  @Post("groups/:id/acknowledge")
  @HttpCode(200)
  @RequireScopes("write", "read:logs")
  @ApiZodResponse(ErrorGroupDetailSchema)
  acknowledge(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.errors.acknowledge(user.userId, id, true);
  }

  @Post("groups/:id/unacknowledge")
  @HttpCode(200)
  @RequireScopes("write", "read:logs")
  @ApiZodResponse(ErrorGroupDetailSchema)
  unacknowledge(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.errors.acknowledge(user.userId, id, false);
  }
}
