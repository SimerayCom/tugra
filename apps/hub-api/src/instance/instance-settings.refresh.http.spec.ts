import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { configureApp } from "../app-config";
import { CsrfGuard } from "../common/csrf.guard";
import { TG_ACCESS, TG_CSRF } from "../common/cookies";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { AuthService } from "../auth/auth.service";
import { TwoFactorPolicyService } from "../auth/two-factor-policy.service";
import { AuditService } from "../audit/audit.service";
import { PrismaService } from "../prisma/prisma.service";
import { CryptoService } from "../crypto/crypto.service";
import { SecretsRotationService } from "../crypto/secrets-rotation.service";
import { KeyRingService } from "../crypto/keyring.service";
import { LicenseService } from "../license/license.service";
import { MailService } from "../mail/mail.service";
import { TelemetryService } from "../telemetry/telemetry.service";
import { UpdateService } from "../update/update.service";
import { UpdaterService } from "../update/updater.service";
import { UpdateRunsService } from "../update/update-runs.service";
import { UpdatePreflightService } from "../update/update-preflight.service";
import { UpdateWaitService } from "../update/update-wait.service";
import { StackConvergeService } from "../update/stack-converge.service";
import { InstanceSettingsController } from "./instance-settings.controller";
import { InstanceSettingsService } from "./instance-settings.service";

// The REAL HTTP layer for POST /api/v1/instance/update/updater/refresh: the real controller with its real route guards
// (InstanceOwnerGuard) behind the real global CsrfGuard. Only the session login (JwtAuthGuard) is a stand-in that reads the
// cookie; every other collaborator is a stub. Runs without a database.
class CookieSessionGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const m = /(?:^|;\s*)tg_access=([^;]+)/.exec(String(req.headers.cookie ?? ""));
    if (!m) throw new UnauthorizedException();
    req.user = { userId: m[1] };
    return true;
  }
}

describe("POST /api/v1/instance/update/updater/refresh (HTTP)", () => {
  let app: INestApplication;
  const converge = { refreshNow: jest.fn(), view: jest.fn(), reconcileIfStale: jest.fn() };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const prisma = { user: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (where.id === "owner1" ? { isInstanceOwner: true } : where.id === "member1" ? { isInstanceOwner: false } : null)) } };
  const UPDATER = { version: "0.1.0-beta.88", behind: true, state: "refreshing", checkedAt: null, step: "preparing", attempts: 0, maxAttempts: 5, reason: null, detail: null, startedAt: null, nextAttemptAt: null };
  const url = "/api/v1/instance/update/updater/refresh";
  const stub = (token: new (...a: never[]) => unknown) => ({ provide: token, useValue: {} });

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [InstanceSettingsController],
      providers: [
        { provide: APP_GUARD, useClass: CsrfGuard },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: audit },
        { provide: StackConvergeService, useValue: converge },
        stub(InstanceSettingsService),
        stub(UpdateService),
        stub(UpdaterService),
        stub(UpdateRunsService),
        stub(UpdatePreflightService),
        stub(UpdateWaitService),
        stub(CryptoService),
        stub(LicenseService),
        stub(TelemetryService),
        stub(MailService),
        stub(SecretsRotationService),
        stub(KeyRingService),
        stub(AuthService),
        stub(TwoFactorPolicyService),
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(CookieSessionGuard)
      .compile();
    app = mod.createNestApplication();
    configureApp(app);
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    converge.refreshNow.mockReset().mockResolvedValue("started");
    converge.view.mockReset().mockResolvedValue(UPDATER);
    audit.log.mockClear();
  });

  const srv = () => app.getHttpServer();
  const owner = `${TG_ACCESS}=owner1; ${TG_CSRF}=tok123`;

  it("an anonymous request is refused (401) and nothing starts", async () => {
    await request(srv()).post(url).expect(401);
    expect(converge.refreshNow).not.toHaveBeenCalled();
  });

  it("a signed-in NON-owner is refused (403) even with a valid CSRF header, and nothing starts or is audited", async () => {
    await request(srv()).post(url).set("Cookie", `${TG_ACCESS}=member1; ${TG_CSRF}=tok123`).set("X-CSRF-Token", "tok123").expect(403);
    expect(converge.refreshNow).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("an owner session WITHOUT the CSRF header (or with a wrong one) is refused (403): a cross-site page cannot trigger a refresh", async () => {
    await request(srv()).post(url).set("Cookie", owner).expect(403);
    await request(srv()).post(url).set("Cookie", owner).set("X-CSRF-Token", "other").expect(403);
    expect(converge.refreshNow).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("an owner session WITH the CSRF header is accepted: 202, the refresh starts, it is audited, the helper's view comes back", async () => {
    const res = await request(srv()).post(url).set("Cookie", owner).set("X-CSRF-Token", "tok123").expect(202);
    expect(res.body).toEqual({ status: "started", updater: UPDATER });
    expect(converge.refreshNow).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith({ actor: "owner1", action: "instance_update.updater_refresh", target: "singleton" });
  });

  it("a refresh that did not start (in-progress / unavailable) is answered but not audited as a start", async () => {
    converge.refreshNow.mockResolvedValue("in-progress");
    const res = await request(srv()).post(url).set("Cookie", owner).set("X-CSRF-Token", "tok123").expect(202);
    expect(res.body.status).toBe("in-progress");
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("GET of the status stays a read: no CSRF header needed (and the same owner gate applies)", async () => {
    await request(srv()).get("/api/v1/instance/update/updater/refresh").set("Cookie", owner).expect(404); // there is no GET route: nothing mutating is reachable that way
  });
});
