import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ApiZodBody } from "../openapi/openapi";
import { CoolifyRetireService } from "./coolify-retire.service";
import { RetireKeySchema, RetireStartSchema, type RetireKeyBody, type RetireStartBody } from "./dto";

/**
 * "Retire from Coolify" for one server Tugra took over: a verified backup of Coolify, then the server archived in Coolify (never deleted).
 * Team OWNER of both the server and the Coolify host for everything that acts; an admin may read.
 */
@ApiTags("coolify-cleanup")
@ApiSecurity("pat")
@Controller("coolify-retire")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class CoolifyRetireController {
  constructor(private readonly retire: CoolifyRetireService) {}

  /** The newest retire of a server (null when there is none). */
  @Get("servers/:serverId")
  latest(@CurrentUser() user: AuthUser, @Param("serverId") serverId: string) {
    return this.retire.latest(user.userId, serverId);
  }

  /** Back Coolify up, then archive the server in Coolify (202: it runs in the background). */
  @Post("servers/:serverId")
  @HttpCode(202)
  @RequireScopes("write")
  @ApiZodBody(RetireStartSchema)
  start(@CurrentUser() user: AuthUser, @Param("serverId") serverId: string, @Body(new ZodValidationPipe(RetireStartSchema)) body: RetireStartBody) {
    return this.retire.start(user.userId, serverId, body);
  }

  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.retire.get(user.userId, id);
  }

  /** Put the server's Coolify row back as it was before the archive. */
  @Post(":id/undo")
  @HttpCode(200)
  @RequireScopes("write")
  undo(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.retire.undo(user.userId, id);
  }

  /** Take Coolify's SSH key off the retired server (authorized_keys backed up first; the last key is never taken out). */
  @Post(":id/ssh-key")
  @HttpCode(200)
  @RequireScopes("write")
  @ApiZodBody(RetireKeySchema)
  removeKey(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(RetireKeySchema)) body: RetireKeyBody) {
    return this.retire.removeKey(user.userId, id, body);
  }
}
