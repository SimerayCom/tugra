import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  UseGuards,
} from "@nestjs/common";
import { ApiCookieAuth, ApiTags } from "@nestjs/swagger";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { ApiTokensService, ApiTokenUseViewSchema, ApiTokenViewSchema, CreateApiTokenResultSchema } from "./api-tokens.service";
import { CreateApiTokenInput, CreateApiTokenSchema, RotateApiTokenInput, RotateApiTokenSchema, UpdateApiTokenInput, UpdateApiTokenSchema } from "./dto";

@ApiTags("api-tokens")
@ApiCookieAuth("session")
@Controller("api-tokens")
@UseGuards(JwtAuthGuard) // managed with your login session, not with a token
export class ApiTokensController {
  constructor(private readonly tokens: ApiTokensService) {}

  @Get()
  @ApiZodResponse(ApiTokenViewSchema, { isArray: true })
  list(@CurrentUser() user: AuthUser) {
    return this.tokens.list(user.userId);
  }

  // Recent use of one of your own tokens (IP, user agent, tool). Bounded; never contains the token.
  @Get(":id/usage")
  @ApiZodResponse(ApiTokenUseViewSchema, { isArray: true })
  usage(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.tokens.listUses(user.userId, id);
  }

  @Post()
  @ApiZodBody(CreateApiTokenSchema)
  @ApiZodResponse(CreateApiTokenResultSchema, { status: 201 })
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CreateApiTokenSchema)) body: CreateApiTokenInput,
  ) {
    return this.tokens.create(user.userId, body);
  }

  // Rename and/or narrow a token's scopes (never widen). Session-only, like the rest of this controller.
  @Patch(":id")
  @HttpCode(200)
  @ApiZodBody(UpdateApiTokenSchema)
  @ApiZodResponse(ApiTokenViewSchema)
  update(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateApiTokenSchema)) body: UpdateApiTokenInput,
  ) {
    return this.tokens.update(user.userId, id, body);
  }

  // Re-issue the secret for an existing token (old one dies immediately); returns the new raw value once. With `expiresInDays` it also
  // gets a new expiry, which is how an expired token is renewed.
  @Post(":id/rotate")
  @HttpCode(200)
  @ApiZodBody(RotateApiTokenSchema, { required: false })
  @ApiZodResponse(CreateApiTokenResultSchema)
  rotate(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(RotateApiTokenSchema.nullish())) body?: RotateApiTokenInput | null) {
    return this.tokens.rotate(user.userId, id, body ?? {});
  }

  @Delete(":id")
  @HttpCode(200)
  async revoke(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.tokens.revoke(user.userId, id);
    return { ok: true };
  }
}
