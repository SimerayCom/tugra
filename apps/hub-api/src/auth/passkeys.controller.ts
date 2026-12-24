import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req, Res, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { AllowUnverified } from "../common/allow-unverified.decorator";
import { clearPasskeyCookie, CookieResponse, parseCookies, setAuthCookies, setPasskeyCookie, TG_PASSKEY } from "../common/cookies";
import { CsrfExempt } from "../common/csrf-exempt.decorator";
import { publicUrlFrom, type ReqLike } from "../common/hub-url";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApiZodBody } from "../openapi/openapi";
import { CurrentUser } from "./decorators/current-user.decorator";
import {
  PasskeyAddInput,
  PasskeyAddSchema,
  PasskeyBeginInput,
  PasskeyBeginSchema,
  PasskeyLoginInput,
  PasskeyLoginSchema,
  PasskeyRenameInput,
  PasskeyRenameSchema,
} from "./dto/auth.schemas";
import { JwtAuthGuard } from "./guards/jwt-auth.guard";
import { PasskeysService } from "./passkeys.service";
import { AuthUser } from "./strategies/jwt.strategy";

@ApiTags("auth")
@Controller("auth/passkeys")
@AllowUnverified() // account self-service, like the other auth routes
export class PasskeysController {
  constructor(private readonly passkeys: PasskeysService) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  list(@CurrentUser() user: AuthUser) {
    return this.passkeys.list(user.userId);
  }

  @Post("options")
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiZodBody(PasskeyBeginSchema)
  beginAdd(@CurrentUser() user: AuthUser, @Req() req: ReqLike, @Body(new ZodValidationPipe(PasskeyBeginSchema)) body: PasskeyBeginInput) {
    return this.passkeys.beginAdd(user.userId, publicUrlFrom(req), body.password, body.code);
  }

  @Post()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiZodBody(PasskeyAddSchema)
  add(@CurrentUser() user: AuthUser, @Req() req: ReqLike, @Body(new ZodValidationPipe(PasskeyAddSchema)) body: PasskeyAddInput) {
    return this.passkeys.finishAdd(user.userId, publicUrlFrom(req), body);
  }

  @Patch(":id")
  @UseGuards(JwtAuthGuard)
  @ApiZodBody(PasskeyRenameSchema)
  rename(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(PasskeyRenameSchema)) body: PasskeyRenameInput) {
    return this.passkeys.rename(user.userId, id, body.name);
  }

  @Delete(":id")
  @UseGuards(JwtAuthGuard)
  async remove(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.passkeys.remove(user.userId, id);
    return { ok: true };
  }

  @Post("login/options")
  @HttpCode(200)
  @CsrfExempt()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async beginLogin(@Req() req: ReqLike, @Res({ passthrough: true }) res: CookieResponse) {
    const options = await this.passkeys.beginLogin(publicUrlFrom(req));
    setPasskeyCookie(res, options.challenge);
    return options;
  }

  @Post("login")
  @HttpCode(200)
  @CsrfExempt()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiZodBody(PasskeyLoginSchema)
  async login(
    @Body(new ZodValidationPipe(PasskeyLoginSchema)) body: PasskeyLoginInput,
    @Req() req: { headers?: { cookie?: string | string[] } },
    @Res({ passthrough: true }) res: CookieResponse,
  ) {
    const asked = parseCookies(req.headers?.cookie)[TG_PASSKEY];
    clearPasskeyCookie(res);
    const tokens = await this.passkeys.login(body, asked);
    setAuthCookies(res, tokens);
    return { tokens };
  }
}
