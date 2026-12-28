import { Controller, Get, Header, Param, ParseUUIDPipe, UseGuards } from "@nestjs/common";
import { ApiSecurity, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { AuthUser } from "../auth/strategies/jwt.strategy";
import { ApiZodResponse } from "../openapi/openapi";
import { RunProgressService } from "./run-progress.service";

export const RunProgressSchema = z.object({
  kind: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  total: z.number().int(),
  done: z.number().int(),
  failed: z.number().int(),
  interrupted: z.boolean().optional(),
  items: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      state: z.enum(["pending", "running", "done", "failed", "halted"]),
      startedAt: z.string().optional(),
      finishedAt: z.string().optional(),
      error: z.string().optional(),
    }),
  ),
});

@ApiTags("run-progress")
@ApiSecurity("pat")
@Controller("run-progress")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class RunProgressController {
  constructor(private readonly runs: RunProgressService) {}

  // How far a request of the caller's own got, by the id they sent with it in x-run-key.
  @Get(":key")
  @Header("Cache-Control", "no-store")
  @ApiZodResponse(RunProgressSchema)
  get(@CurrentUser() user: AuthUser, @Param("key", ParseUUIDPipe) key: string) {
    return this.runs.get(user.userId, key);
  }
}
