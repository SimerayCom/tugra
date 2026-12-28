import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { Body, Controller, Get, Post, Query, UseGuards } from "@nestjs/common";
import { ApiQuery, ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ProvisioningService } from "./provisioning.service";
import { OrderOfferQuery, OrderOfferQuerySchema, OrderOfferSchema, ProvisionServerInput, ProvisionServerSchema } from "./dto";

@ApiTags("servers")
@ApiSecurity("pat")
@Controller("servers")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class ProvisioningController {
  constructor(private readonly svc: ProvisioningService) {}

  // POST /servers/provision — static segment, never collides with GET/PUT/DELETE /servers/:id.
  @Post("provision")
  @RequireScopes("deploy") // creates a billable machine with the team's cloud credential
  @ApiZodBody(ProvisionServerSchema)
  provision(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(ProvisionServerSchema)) body: ProvisionServerInput) {
    return this.svc.provision(user.userId, body);
  }

  /** What a paid order at `provider` can choose from, with the listed price of each plan. Reads nothing from the provider. */
  @Get("provision/offer")
  @ApiQuery({ name: "provider", required: true, enum: ["contabo"] })
  @ApiZodResponse(OrderOfferSchema)
  offer(@Query(new ZodValidationPipe(OrderOfferQuerySchema)) _q: OrderOfferQuery) {
    return this.svc.offer();
  }
}
