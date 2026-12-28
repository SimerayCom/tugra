import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { ApiTags, ApiSecurity, ApiQuery } from "@nestjs/swagger";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { canReadSecrets } from "../api-tokens/scopes";
import { RedactSecretsInterceptor } from "../api-tokens/redact-secrets.interceptor";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { SharedVariablesService, SharedVarViewSchema } from "./shared-variables.service";
import { SetSharedVarInput, SetSharedVarSchema, VariableScopeSchema, type VariableScope } from "./dto";
import { Paginated } from "../common/pagination.decorator";

@ApiTags("shared-variables")
@ApiSecurity("pat")
@Controller("shared-variables")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class SharedVariablesController {
  constructor(private readonly vars: SharedVariablesService) {}

  @Get()
  @UseInterceptors(new RedactSecretsInterceptor(["value"]))
  @ApiZodResponse(SharedVarViewSchema, { isArray: true })
  @Paginated()
  @ApiQuery({ name: "projectId", required: false, description: "The variables of this project instead of the team's." })
  @ApiQuery({ name: "environmentId", required: false, description: "The variables of this environment instead of the team's." })
  list(
    @CurrentUser() user: AuthUser,
    @Query("teamId") teamId: string,
    @Query("q") q?: string,
    @Query("projectId") projectId?: string,
    @Query("environmentId") environmentId?: string,
  ) {
    const scope = new ZodValidationPipe(VariableScopeSchema).transform({ projectId: projectId || undefined, environmentId: environmentId || undefined }, { type: "query" }) as VariableScope;
    return this.vars.list(user.userId, teamId, q, scope, { valuesLeave: canReadSecrets(user.scopes ?? []) });
  }

  @Post()
  @ApiZodBody(SetSharedVarSchema)
  @ApiZodResponse(SharedVarViewSchema, { status: 201 })
  upsert(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(SetSharedVarSchema)) body: SetSharedVarInput,
  ) {
    return this.vars.upsert(user.userId, body.teamId, body.key, body.value, { projectId: body.projectId, environmentId: body.environmentId }, body.writeOnly);
  }

  @Delete(":id")
  @HttpCode(200)
  async remove(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.vars.remove(user.userId, id);
    return { ok: true };
  }
}
