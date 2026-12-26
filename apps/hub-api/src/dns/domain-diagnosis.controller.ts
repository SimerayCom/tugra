import { Body, Controller, HttpCode, Param, Post, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { DomainDiagnosisSchema, DomainNameInput, DomainNameSchema, RetryCertificateSchema } from "./domain-diagnosis.dto";
import { DomainDiagnosisService } from "./domain-diagnosis.service";

@ApiTags("apps")
@ApiSecurity("pat")
@Controller("apps/:id/domains")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class DomainDiagnosisController {
  constructor(private readonly svc: DomainDiagnosisService) {}

  /** Follow a request for one of the app's domains step by step (DNS, proxy, ports, route, app, certificate) and stop where it breaks. Changes nothing. */
  @Post("diagnose")
  @HttpCode(200)
  @RequireScopes("read")
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiZodBody(DomainNameSchema)
  @ApiZodResponse(DomainDiagnosisSchema)
  diagnose(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(DomainNameSchema)) body: DomainNameInput) {
    return this.svc.diagnose(user.userId, id, body.hostname);
  }

  /** Ask Let's Encrypt for the domain's certificate again. When its limits leave no room, nothing is asked and `nextAttemptAt` says when it can be. */
  @Post("retry-certificate")
  @HttpCode(200)
  @RequireScopes("write")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiZodBody(DomainNameSchema)
  @ApiZodResponse(RetryCertificateSchema)
  retry(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(DomainNameSchema)) body: DomainNameInput) {
    return this.svc.retryCertificate(user.userId, id, body.hostname);
  }
}
