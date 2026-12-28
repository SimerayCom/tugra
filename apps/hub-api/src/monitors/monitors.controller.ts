import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from "@nestjs/common";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { ApiTags, ApiSecurity } from "@nestjs/swagger";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { Paginated } from "../common/pagination.decorator";
import { MonitorsService, MonitorViewSchema, PingUrlSchema } from "./monitors.service";
import {
  BulkMonitorChannelsInput,
  BulkMonitorChannelsSchema,
  CreateMonitorInput,
  CreateMonitorSchema,
  UpdateMonitorInput,
  UpdateMonitorSchema,
} from "./dto";

@ApiTags("monitors")
@ApiSecurity("pat")
@Controller("monitors")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class MonitorsController {
  constructor(private readonly monitors: MonitorsService) {}

  @Get()
  @ApiZodResponse(MonitorViewSchema, { isArray: true })
  @Paginated()
  list(@CurrentUser() user: AuthUser, @Query("q") q?: string) {
    return this.monitors.list(user.userId, q);
  }

  @Post()
  @ApiZodBody(CreateMonitorSchema)
  @ApiZodResponse(MonitorViewSchema, { status: 201 })
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CreateMonitorSchema)) body: CreateMonitorInput,
  ) {
    return this.monitors.create(user.userId, body);
  }

  // Static segment before ":id" so it isn't matched as a monitor id.
  @Post("channels/bulk")
  @HttpCode(200)
  @ApiZodBody(BulkMonitorChannelsSchema)
  bulkChannels(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(BulkMonitorChannelsSchema)) body: BulkMonitorChannelsInput,
  ) {
    return this.monitors.setChannelsBulk(user.userId, body.monitorIds, body.channelIds);
  }

  @Get(":id")
  @ApiZodResponse(MonitorViewSchema)
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.monitors.get(user.userId, id);
  }

  @Put(":id")
  @HttpCode(200)
  @ApiZodBody(UpdateMonitorSchema)
  @ApiZodResponse(MonitorViewSchema)
  update(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateMonitorSchema)) body: UpdateMonitorInput,
  ) {
    return this.monitors.update(user.userId, id, body);
  }

  @Get(":id/heartbeats")
  heartbeats(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("limit") limit?: string,
  ) {
    return this.monitors.heartbeats(user.userId, id, limit ? Number(limit) : 60, user.scopes ?? []);
  }

  @Get(":id/uptime")
  uptime(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.monitors.uptime(user.userId, id);
  }

  /** The address a scheduled job pings (type HEARTBEAT). Whoever has it can report for the job, so it needs write access to the monitor. */
  @Get(":id/ping-url")
  @RequireScopes("read:secrets")
  @ApiZodResponse(PingUrlSchema)
  pingUrl(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.monitors.pingUrl(user.userId, id);
  }

  /** Replaces that address; the old one stops working at once. */
  @Post(":id/ping-url")
  @RequireScopes("write", "read:secrets")
  @HttpCode(200)
  @ApiZodResponse(PingUrlSchema)
  replacePingUrl(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.monitors.replacePingUrl(user.userId, id);
  }

  @Post(":id/check")
  @HttpCode(200)
  check(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.monitors.check(user.userId, id);
  }

  /** Take the outage: reminders and escalation stop until the monitor is up again. */
  @Post(":id/acknowledge")
  @HttpCode(200)
  @ApiZodResponse(MonitorViewSchema)
  acknowledge(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.monitors.acknowledge(user.userId, id);
  }

  @Post(":id/unacknowledge")
  @HttpCode(200)
  @ApiZodResponse(MonitorViewSchema)
  unacknowledge(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.monitors.unacknowledge(user.userId, id);
  }

  @Delete(":id")
  @RequireScopes("delete") // a resource delete a delete-scoped token may do (admin still passes); other deletes need admin
  @HttpCode(200)
  async remove(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    await this.monitors.remove(user.userId, id);
    return { ok: true };
  }
}
