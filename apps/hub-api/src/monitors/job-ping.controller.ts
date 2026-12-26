import { Controller, Get, Header, HttpCode, Param, Post, Query, Req } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { CsrfExempt } from "../common/csrf-exempt.decorator";
import type { JobOutput } from "./job-ping-body";
import { JobPingService } from "./job-ping.service";

/** One server may run many jobs at the same minute, so the limit per address is generous; the token cannot be guessed. */
const LIMIT = { default: { limit: 600, ttl: 60_000 } };
const MAX_MS = 7 * 24 * 3600_000;
const saysDown = (status: unknown): boolean => typeof status === "string" && status.toLowerCase() === "down";

/**
 * PUBLIC (no session): a scheduled job says that it ran, or with `/fail` that it failed. The token in the address is the permission and
 * opens nothing else. GET and POST do the same; a POST body is the job's output, of which the masked end is kept. `?ms=` is how long the
 * job took. `?status=down`, as Uptime Kuma's push addresses have it, is a failure too: a job moved here by changing only the address must
 * not report its failures as good runs. The answer never tells anything about the monitor.
 */
@ApiTags("monitors")
@Controller("webhooks/heartbeat")
export class JobPingController {
  constructor(private readonly jobs: JobPingService) {}

  @Get(":token")
  @Header("Cache-Control", "no-store")
  @Throttle(LIMIT)
  ping(@Param("token") token: string, @Query("ms") ms?: string, @Query("status") status?: string) {
    return this.take(token, saysDown(status), null, ms);
  }

  @Post(":token")
  @HttpCode(200)
  @CsrfExempt()
  @Throttle(LIMIT)
  pingWithOutput(@Param("token") token: string, @Req() req: { body?: unknown }, @Query("ms") ms?: string, @Query("status") status?: string) {
    return this.take(token, saysDown(status), req.body, ms);
  }

  @Get(":token/fail")
  @Header("Cache-Control", "no-store")
  @Throttle(LIMIT)
  fail(@Param("token") token: string, @Query("ms") ms?: string) {
    return this.take(token, true, null, ms);
  }

  @Post(":token/fail")
  @HttpCode(200)
  @CsrfExempt()
  @Throttle(LIMIT)
  failWithOutput(@Param("token") token: string, @Req() req: { body?: unknown }, @Query("ms") ms?: string) {
    return this.take(token, true, req.body, ms);
  }

  private async take(token: string, failed: boolean, body: unknown, ms?: string) {
    const output = body && typeof (body as JobOutput).text === "string" ? { text: (body as JobOutput).text, cut: (body as JobOutput).cut === true } : null;
    const took = Number(ms);
    await this.jobs.ping(token, failed, output, Number.isFinite(took) && took > 0 ? Math.min(Math.round(took), MAX_MS) : 0);
    return { ok: true };
  }
}
