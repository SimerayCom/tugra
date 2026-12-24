import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, UseGuards } from "@nestjs/common";
import { ApiCookieAuth, ApiQuery, ApiSecurity, ApiTags } from "@nestjs/swagger";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { InstanceOwnerGuard } from "../instance/instance-owner.guard";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { AppImageScanSchema, ImageScanSettingsSchema, ImageScanSummarySchema, UpdateImageScanSettingsInput, UpdateImageScanSettingsSchema } from "./dto";
import { ImageScanService } from "./image-scan.service";

/** Known vulnerabilities in the images of the caller's apps. */
@ApiTags("image-scan")
@ApiSecurity("pat")
@Controller("image-scan")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class ImageScanController {
  constructor(private readonly scans: ImageScanService) {}

  @Get("apps")
  @ApiQuery({ name: "teamId", required: false })
  @ApiZodResponse(ImageScanSummarySchema)
  summary(@CurrentUser() user: AuthUser, @Query("teamId") teamId?: string) {
    return this.scans.summary(user.userId, teamId || undefined);
  }

  @Get("apps/:id")
  @ApiZodResponse(AppImageScanSchema)
  app(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.scans.appView(user.userId, id);
  }

  @Post("apps/:id/scan")
  @HttpCode(200)
  @RequireScopes("deploy")
  @ApiZodResponse(AppImageScanSchema)
  scan(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.scans.scanApp(user.userId, id);
  }
}

/** The owner's switch; a session route like the other instance settings. */
@ApiTags("instance")
@ApiCookieAuth("session")
@Controller("instance/image-scan")
@UseGuards(JwtAuthGuard, InstanceOwnerGuard)
export class ImageScanSettingsController {
  constructor(private readonly scans: ImageScanService) {}

  @Get()
  @ApiZodResponse(ImageScanSettingsSchema)
  get() {
    return this.scans.settings();
  }

  @Put()
  @ApiZodBody(UpdateImageScanSettingsSchema)
  @ApiZodResponse(ImageScanSettingsSchema)
  update(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(UpdateImageScanSettingsSchema)) body: UpdateImageScanSettingsInput) {
    return this.scans.setEnabled(user.userId, body.enabled);
  }
}
