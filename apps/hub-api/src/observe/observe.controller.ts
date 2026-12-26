import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, Post, Put, Query, Req, Res, UseGuards } from "@nestjs/common";
import { ApiExcludeController, ApiQuery, ApiSecurity, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import type { IncomingMessage } from "node:http";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { AuthUser } from "../auth/strategies/jwt.strategy";
import { CsrfExempt } from "../common/csrf-exempt.decorator";
import { queryFlag } from "../common/query-flag";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import { ObserveEnvSchema, ObserveLogsSchema, ObserveMetricsSchema, ObserveViewSchema, TraceDetailSchema, TraceListSchema, UpdateObserveSchema, type UpdateObserveInput } from "./dto";
import { TOKEN_HEADER } from "./observe-env";
import { ObserveService, WINDOW_MAX_MS, type Window } from "./observe.service";
import { LOG_LEVELS, SIGNALS, type Signal } from "./otlp";
import { readOtlpBody } from "./otlp-body";

const HOUR_MS = 3_600_000;

/** The window asked for, in unix milliseconds: the last hour by default, a day at most. */
export function readWindow(from: string | undefined, to: string | undefined, now = Date.now()): Window {
  const end = to === undefined || to === "" ? now : Number(to);
  const start = from === undefined || from === "" ? end - HOUR_MS : Number(from);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > 8.64e15 || start >= end) throw new BadRequestException("from and to must be unix times in milliseconds, from before to");
  if (end - start > WINDOW_MAX_MS) throw new BadRequestException("a window can be a day long at most");
  return { from: Math.floor(start), to: Math.ceil(end) };
}

/** An app's traces, logs and metrics. Everything needs what its logs need: apps:config on the team, and read:logs for a token. */
@ApiTags("apps")
@ApiSecurity("pat")
@Controller("apps/:id/observe")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class ObserveController {
  constructor(private readonly observe: ObserveService) {}

  @Get()
  @ApiZodResponse(ObserveViewSchema)
  view(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.observe.view(user.userId, id);
  }

  // reaches the app's environment at its next deploy, like the other settings that do
  @Put()
  @RequireScopes("deploy")
  @ApiZodBody(UpdateObserveSchema)
  @ApiZodResponse(ObserveViewSchema)
  update(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(UpdateObserveSchema)) body: UpdateObserveInput) {
    return this.observe.update(user.userId, id, body);
  }

  /** The variables that make an OpenTelemetry SDK send here. A deploy sets them by itself; this is for a compose file or another place. */
  @Get("env")
  @RequireScopes("read:secrets") // holds the sending token
  @Header("Cache-Control", "no-store")
  @ApiZodResponse(ObserveEnvSchema)
  env(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.observe.env(user.userId, id);
  }

  @Post("rotate-token")
  @HttpCode(200)
  @RequireScopes("deploy")
  @ApiZodResponse(ObserveViewSchema)
  rotate(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.observe.rotateToken(user.userId, id);
  }

  @Get("traces")
  @RequireScopes("read:logs")
  @ApiQuery({ name: "from", required: false })
  @ApiQuery({ name: "to", required: false })
  @ApiQuery({ name: "q", required: false })
  @ApiQuery({ name: "errors", required: false })
  @ApiQuery({ name: "minMs", required: false })
  @ApiZodResponse(TraceListSchema)
  traces(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("from") from?: string, @Query("to") to?: string, @Query("q") q?: string, @Query("errors") errors?: string, @Query("minMs") minMs?: string) {
    const min = Number(minMs);
    return this.observe.traces(user.userId, id, readWindow(from, to), { q: q?.slice(0, 200), errors: queryFlag(errors), minMs: Number.isFinite(min) && min > 0 ? min : undefined });
  }

  /** One trace with its spans; `at` is the time its row had. */
  @Get("traces/:traceId")
  @RequireScopes("read:logs")
  @ApiQuery({ name: "at" })
  @ApiZodResponse(TraceDetailSchema)
  trace(@CurrentUser() user: AuthUser, @Param("id") id: string, @Param("traceId") traceId: string, @Query("at") at?: string) {
    const time = Number(at);
    if (!at || !Number.isFinite(time) || time <= 0 || time > 8.64e14) throw new BadRequestException("at must be a unix time in milliseconds");
    return this.observe.trace(user.userId, id, traceId, time);
  }

  @Get("logs")
  @RequireScopes("read:logs")
  @ApiQuery({ name: "from", required: false })
  @ApiQuery({ name: "to", required: false })
  @ApiQuery({ name: "q", required: false })
  @ApiQuery({ name: "level", required: false, description: `comma-separated: ${LOG_LEVELS.join(", ")}` })
  @ApiQuery({ name: "trace", required: false })
  @ApiZodResponse(ObserveLogsSchema)
  logs(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("from") from?: string, @Query("to") to?: string, @Query("q") q?: string, @Query("level") level?: string, @Query("trace") trace?: string) {
    const asked = (level ?? "").split(",");
    return this.observe.logs(user.userId, id, readWindow(from, to), { q: q?.slice(0, 200), levels: LOG_LEVELS.filter((l) => asked.includes(l)), trace: trace || undefined });
  }

  /** The names of the metrics of a window, and with `name` the values of one. */
  @Get("metrics")
  @RequireScopes("read:logs")
  @ApiQuery({ name: "from", required: false })
  @ApiQuery({ name: "to", required: false })
  @ApiQuery({ name: "name", required: false })
  @ApiZodResponse(ObserveMetricsSchema)
  metrics(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("from") from?: string, @Query("to") to?: string, @Query("name") name?: string) {
    return this.observe.metrics(user.userId, id, readWindow(from, to), name || undefined);
  }
}

type OtlpRequest = IncomingMessage & { headers: Record<string, string | string[] | undefined> };
const header = (req: OtlpRequest, name: string): string => {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? "";
};

/**
 * PUBLIC (no session): where apps send their OpenTelemetry data (OTLP over HTTP, protobuf or JSON). The token says which app it is and
 * opens nothing else; it is checked before the body is read. All apps of a server share one address, so the limit per address is generous;
 * what one app may send is limited in the service.
 */
@ApiExcludeController()
@Controller("webhooks/otlp/v1")
export class OtlpController {
  constructor(private readonly observe: ObserveService) {}

  @Post(":signal")
  @HttpCode(200)
  @CsrfExempt()
  @Throttle({ default: { limit: 6_000, ttl: 60_000 } })
  async take(@Param("signal") signal: string, @Req() req: OtlpRequest, @Res() res: { setHeader(k: string, v: string): void; end(body?: string): void }) {
    if (!(SIGNALS as readonly string[]).includes(signal)) throw new BadRequestException("send to v1/traces, v1/logs or v1/metrics");
    const sender = await this.observe.admit(header(req, TOKEN_HEADER) || /^Bearer (\S+)$/i.exec(header(req, "authorization"))?.[1] || "");
    const type = header(req, "content-type").split(";")[0]!.trim().toLowerCase();
    const json = type === "application/json";
    if (!json && type !== "application/x-protobuf") throw new BadRequestException("send application/x-protobuf or application/json");
    await this.observe.ingest(sender, signal as Signal, json, await readOtlpBody(req, header(req, "content-encoding")));
    // the answer has the type of the request; an empty message says that everything was taken
    res.setHeader("content-type", type);
    res.end(json ? "{}" : undefined);
  }
}
