import { Body, Controller, Get, HttpCode, Post, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { BackupFixResultSchema, BackupHealthSchema, BackupHealthService } from "./backup-health.service";
import { BackupFixInput, BackupFixSchema } from "./dto";

@ApiTags("backups")
@ApiSecurity("pat")
@Controller("backup-health")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class BackupHealthController {
  constructor(private readonly backupHealth: BackupHealthService) {}

  @Get()
  @ApiZodResponse(BackupHealthSchema)
  health(@CurrentUser() user: AuthUser) {
    return this.backupHealth.health(user.userId);
  }

  @Post("bulk")
  @HttpCode(200)
  @ApiZodBody(BackupFixSchema)
  @ApiZodResponse(BackupFixResultSchema, { isArray: true })
  fix(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(BackupFixSchema)) body: BackupFixInput) {
    return this.backupHealth.fix(user.userId, body);
  }
}
