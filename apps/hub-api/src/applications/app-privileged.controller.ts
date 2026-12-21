import { Body, Controller, HttpCode, Param, Put, UseGuards } from "@nestjs/common";
import { ApiTags, ApiCookieAuth, ApiOperation } from "@nestjs/swagger";
import { ApiZodBody } from "../openapi/openapi";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { InstanceOwnerGuard } from "../instance/instance-owner.guard";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ApplicationsService } from "./applications.service";
import { SetAllowPrivilegedDockerOptionsSchema, SetAllowProxyLabelsSchema, type SetAllowPrivilegedDockerOptionsInput, type SetAllowProxyLabelsInput } from "./dto";

/**
 * INSTANCE-OWNER-ONLY, session-based toggle for the per-app host-privilege gate
 * (Application.allowPrivilegedDockerOptions). It lives on its OWN controller — not ApplicationsController —
 * precisely because that controller is PAT-capable (ApiAuthGuard): granting host-root power must never be
 * reachable by a stolen or low-scope personal-access token. JwtAuthGuard = session cookie only; the owner is
 * verified from the DB by InstanceOwnerGuard and need not be a member of the app's team. The route path is
 * distinct from ApplicationsController's :id/docker-options, so the two controllers don't collide.
 */
@ApiTags("applications")
@ApiCookieAuth("session")
@Controller("apps")
@UseGuards(JwtAuthGuard, InstanceOwnerGuard)
export class AppPrivilegedController {
  constructor(private readonly apps: ApplicationsService) {}

  @Put(":id/allow-privileged-docker-options")
  @ApiOperation({
    summary: "Allow privileged host options and raw sockets for an app (instance owner only)",
    description:
      "Instance owner, over a session (never a token). Turns on, for this app only: privileged docker options (--privileged, --device, host namespaces, host binds) and RAW SOCKETS. " +
      "Every container Tugra runs for an app has the NET_RAW capability dropped by default: without it a container cannot forge the source address of a packet or send ARP replies on the networks it shares with other apps and with the ingress proxy. " +
      "With this switch on, the app's containers keep Docker's default capabilities, NET_RAW included, and `cap_add: [NET_RAW]` / `--cap-add NET_RAW` are accepted. The change is recorded in the audit log. Applies on the next deploy.",
  })
  @HttpCode(200)
  @ApiZodBody(SetAllowPrivilegedDockerOptionsSchema)
  async set(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetAllowPrivilegedDockerOptionsSchema)) body: SetAllowPrivilegedDockerOptionsInput,
  ) {
    await this.apps.setAllowPrivilegedDockerOptions(user.userId, id, body.allow);
    return { ok: true };
  }

  @Put(":id/allow-proxy-labels")
  @ApiOperation({
    summary: "Allow the app's own traefik.* labels (instance owner only)",
    description:
      "Instance owner, over a session (never a token). Turns on, for this app only: `traefik.*` labels in its Docker options (`--label`) and in its compose file. " +
      "Such a label can declare any router on the shared proxy, including one for a hostname another app serves, which is why only the owner may allow it. " +
      "`tugra.*` and `com.docker.*` labels stay refused. Turning it off clears stored Docker options that no longer pass; a compose file is left as it is and its next deploy is refused with the reason. Recorded in the audit log. Applies on the next deploy.",
  })
  @HttpCode(200)
  @ApiZodBody(SetAllowProxyLabelsSchema)
  async setProxyLabels(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(SetAllowProxyLabelsSchema)) body: SetAllowProxyLabelsInput,
  ) {
    await this.apps.setAllowProxyLabels(user.userId, id, body.allow);
    return { ok: true };
  }
}
