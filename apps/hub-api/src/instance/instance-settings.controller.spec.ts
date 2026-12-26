import { InstanceSettingsController } from "./instance-settings.controller";
import type { InstanceSettingsService } from "./instance-settings.service";
import type { AuditService } from "../audit/audit.service";
import type { AuthUser } from "../auth/strategies/jwt.strategy";
import type { UpdateService } from "../update/update.service";
import type { UpdaterService } from "../update/updater.service";
import type { StackConvergeService } from "../update/stack-converge.service";
import type { ConfigService } from "@nestjs/config";
import type { AuthService } from "../auth/auth.service";
import type { CryptoService } from "../crypto/crypto.service";
import type { LicenseService } from "../license/license.service";
import type { TelemetryService } from "../telemetry/telemetry.service";
import type { MailService } from "../mail/mail.service";
import { RotateSecretsKeySchema, SecretsKeyIdParamSchema } from "./secrets-key.dto";
import { UpdateMailSettingsSchema, MailTestSchema, UpdateInstanceSettingsSchema } from "./dto";
import { REQUIRE_EDITION } from "../common/edition";

// The SSRF guard does real DNS resolution (tested in safe-url's own spec); mock it here so the controller
// tests are deterministic and offline. Default: resolves (safe). A test overrides it to reject for the
// private-issuer case.
jest.mock("../notifications/safe-url", () => ({
  assertSafeUrl: jest.fn().mockResolvedValue(undefined),
  allowPrivateTargets: jest.fn(() => false),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
import { assertSafeUrl } from "../notifications/safe-url";
const mockAssertSafeUrl = assertSafeUrl as jest.Mock;
beforeEach(() => mockAssertSafeUrl.mockReset().mockResolvedValue(undefined));

const OWNER = { userId: "owner1", scopes: ["*"] } as AuthUser;
const REQ = { headers: { host: "hub.acme.test" } };

interface CurrentSettings {
  apiEnabled: boolean;
  apiAllowedIps: string[];
  publicUrl?: string | null;
  acmeEmail?: string | null;
  oidcEnabled?: boolean;
  oidcIssuer?: string | null;
  oidcClientId?: string | null;
  oidcClientSecretEnc?: string | null;
  oidcAllowedDomains?: string[];
  require2faForAdmins?: boolean;
  panelDomain?: string | null;
  defaultTimezone?: string | null;
}

function make(current: CurrentSettings, opts: { env?: Record<string, string>; ownerTwoFa?: boolean } = {}) {
  const full = {
    publicUrl: null,
    acmeEmail: null,
    oidcEnabled: false,
    oidcIssuer: null,
    oidcClientId: null,
    oidcClientSecretEnc: null,
    oidcAllowedDomains: [] as string[],
    require2faForAdmins: false,
    panelDomain: null as string | null,
    defaultTimezone: null as string | null,
    ...current,
  };
  const updated = { ...full };
  const settings = {
    get: jest.fn().mockResolvedValue(full),
    update: jest.fn().mockImplementation((patch) => Promise.resolve(Object.assign(updated, patch))),
    getMailSettings: jest.fn().mockResolvedValue({ provider: "smtp", host: "h", port: 587, secure: false, user: "u", from: "a@b.co", hasPassword: true, hasResendKey: false }),
    setMailSettings: jest.fn().mockResolvedValue({ provider: "smtp", host: "h", port: 587, secure: false, user: "u", from: "a@b.co", hasPassword: true, hasResendKey: false }),
    effectiveBranding: jest.fn().mockResolvedValue({ name: "Acme", logoUrl: null, faviconUrl: null, accentColor: "#112233", hidePoweredBy: true }),
  } as unknown as InstanceSettingsService;
  const audit = { log: jest.fn() } as unknown as AuditService;
  const crypto = { encrypt: jest.fn((s: string) => `ENC(${s})`) } as unknown as CryptoService;
  const update = {
    getStatus: jest.fn().mockResolvedValue({
      current: "0.0.0-dev",
      latest: null,
      channel: "stable",
      channelSource: "auto",
      updateAvailable: false,
      changelogUrl: null,
      autoUpdate: false,
      lastCheckedAt: "2026-11-15T10:00:00.000Z",
    }),
    refreshIfStale: jest.fn(),
    checkRemote: jest.fn().mockResolvedValue({ status: "unconfigured" }),
  } as unknown as UpdateService;
  const updater = {
    requestUpdate: jest.fn().mockResolvedValue({ status: "started", targetVersion: "0.2.0" }),
    getProgress: jest.fn().mockResolvedValue({ phase: "idle", targetVersion: null, error: null, code: null, needBytes: null, haveBytes: null, path: null }),
    getHalfUpdate: jest.fn().mockResolvedValue(null),
    listInFlight: jest.fn().mockResolvedValue([]),
    getHold: jest.fn().mockResolvedValue(null),
  } as unknown as UpdaterService;
  const converge = {
    view: jest.fn().mockResolvedValue({ version: "0.1.0-beta.17", behind: true, state: "behind", checkedAt: "2026-11-17T08:00:00.000Z" }),
    reconcileIfStale: jest.fn(),
    refreshNow: jest.fn().mockResolvedValue("started"),
  } as unknown as StackConvergeService;
  const license = {
    status: jest.fn().mockReturnValue({ plan: "community", valid: false, expiresAt: null, source: null }),
    verifyToken: jest.fn().mockResolvedValue({ edition: "pro", expiresAt: Date.now() + 3600_000 }),
    refresh: jest.fn().mockResolvedValue(undefined),
  } as unknown as LicenseService;
  const telemetry = {
    status: jest.fn().mockResolvedValue({ enabled: true, forcedOff: false, dbEnabled: true, hubId: "0123456789abcdef0123456789abcdef", lastSentAt: null, intervalMin: 1440, endpoint: "https://api.tugra.io/v1/hubs/report", payload: {} }),
    setEnabled: jest.fn().mockResolvedValue(undefined),
    sendNow: jest.fn().mockResolvedValue({ status: "sent" }),
    resetIdentity: jest.fn().mockResolvedValue("fedcba9876543210fedcba9876543210"),
  } as unknown as TelemetryService;
  const mail = {
    refresh: jest.fn().mockResolvedValue(undefined),
    source: jest.fn().mockReturnValue("db"),
    sendTest: jest.fn().mockResolvedValue({ ok: true }),
  } as unknown as MailService;
  const rotation = { status: jest.fn().mockResolvedValue({ currentKeyId: "k", previousKeyIds: [] }), start: jest.fn().mockReturnValue({ startedAt: new Date() }) };
  const keyring = {
    statusView: jest.fn().mockResolvedValue({ currentKeyId: "k", previousKeyIds: [], keys: [], epoch: 0, degraded: null, downgradeSafe: true }),
    rotate: jest.fn().mockResolvedValue({ keyId: "0123456789abcdef", epoch: 1, reencryptStarted: true }),
    retire: jest.fn().mockResolvedValue({ keyId: "0123456789abcdef", state: "RETIRED" }),
    restore: jest.fn().mockResolvedValue({ keyId: "0123456789abcdef", state: "DECRYPT_ONLY" }),
  };
  const config = { get: jest.fn((k: string) => opts.env?.[k]) } as unknown as ConfigService;
  const auth = { me: jest.fn().mockResolvedValue({ id: "owner1", email: "owner@acme.test", twoFaEnabled: opts.ownerTwoFa ?? false }) } as unknown as AuthService;
  const runs = { latest: jest.fn().mockResolvedValue(null), view: jest.fn().mockResolvedValue(null) };
  const preflight = { start: jest.fn().mockResolvedValue(undefined), view: jest.fn().mockResolvedValue({ status: "ready" }) };
  const wait = { request: jest.fn(), cancel: jest.fn().mockResolvedValue(true), view: jest.fn().mockResolvedValue(null) };
  return { runs, preflight, wait, ctrl: new InstanceSettingsController(settings, audit, update, updater, crypto, license, telemetry, mail, rotation as never, keyring as never, converge, config, auth, { invalidate: jest.fn() } as never, runs as never, preflight as never, wait as never), auth, converge, settings, audit, update, updater, crypto, license, telemetry, mail, rotation, keyring };
}

const ORIGINAL_EDITION = process.env.TUGRA_EDITION;
afterEach(() => {
  if (ORIGINAL_EDITION === undefined) delete process.env.TUGRA_EDITION;
  else process.env.TUGRA_EDITION = ORIGINAL_EDITION;
});

describe("InstanceSettingsController", () => {
  it("returns the API-gating fields, onboarding basics, plus the read-only env edition", async () => {
    process.env.TUGRA_EDITION = "pro";
    const { ctrl } = make({ apiEnabled: true, apiAllowedIps: ["10.0.0.0/8"], publicUrl: "https://hub.example.com", acmeEmail: "a@b.co" });
    expect(await ctrl.getSettings(OWNER, REQ)).toEqual({
      apiEnabled: true,
      apiAllowedIps: ["10.0.0.0/8"],
      publicUrl: "https://hub.example.com",
      acmeEmail: "a@b.co",
      require2fa: false,
      defaultTimezone: null,
      suggested: { publicUrl: "http://hub.acme.test", acmeEmail: "owner@acme.test" },
      edition: "pro",
    });
  });

  it("suggests the install-time values (HUB_PUBLIC_URL, ACME_EMAIL) for the still-empty onboarding fields", async () => {
    const { ctrl } = make({ apiEnabled: true, apiAllowedIps: [] }, { env: { HUB_PUBLIC_URL: "https://hub.acme.test/", ACME_EMAIL: "ops@acme.test" } });
    expect(await ctrl.getSettings(OWNER, REQ)).toMatchObject({ publicUrl: null, acmeEmail: null, suggested: { publicUrl: "https://hub.acme.test", acmeEmail: "ops@acme.test" } });
  });

  it("falls back to the panel domain, then the owner's email, when there is no HUB_PUBLIC_URL / real ACME_EMAIL", async () => {
    const { ctrl } = make({ apiEnabled: true, apiAllowedIps: [] }, { env: { PANEL_DOMAIN: "panel.acme.test", ACME_EMAIL: "admin@example.com" } });
    expect(await ctrl.getSettings(OWNER, REQ)).toMatchObject({ suggested: { publicUrl: "https://panel.acme.test", acmeEmail: "owner@acme.test" } });
  });

  it("turning 'Require 2FA' on is refused for an owner without 2FA (never strand the owner)", async () => {
    const { ctrl, settings } = make({ apiEnabled: true, apiAllowedIps: [] }, { ownerTwoFa: false });
    await expect(ctrl.updateSettings(OWNER, { require2fa: true })).rejects.toThrow(/two-factor/);
    expect(settings.update).not.toHaveBeenCalled();
  });

  it("turning 'Require 2FA' on works once the owner has 2FA; turning it off needs no 2FA and both are audited", async () => {
    const { ctrl, settings, audit } = make({ apiEnabled: true, apiAllowedIps: [] }, { ownerTwoFa: true });
    const on = await ctrl.updateSettings(OWNER, { require2fa: true });
    expect(settings.update).toHaveBeenCalledWith({ require2faForAdmins: true });
    expect(on.require2fa).toBe(true);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "instance_settings.update", meta: { require2fa: true } }));
    const noTwoFa = make({ apiEnabled: true, apiAllowedIps: [] }, { ownerTwoFa: false });
    await noTwoFa.ctrl.updateSettings(OWNER, { require2fa: false });
    expect(noTwoFa.settings.update).toHaveBeenCalledWith({ require2faForAdmins: false });
  });

  it("patches apiEnabled + apiAllowedIps (dropping blanks) and audits", async () => {
    const { ctrl, settings, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    const res = await ctrl.updateSettings(OWNER, { apiEnabled: false, apiAllowedIps: ["1.2.3.4", "", "  ", "10.0.0.0/8"] });
    expect(settings.update).toHaveBeenCalledWith({ apiEnabled: false, apiAllowedIps: ["1.2.3.4", "10.0.0.0/8"] });
    expect(res).toEqual({ apiEnabled: false, apiAllowedIps: ["1.2.3.4", "10.0.0.0/8"], publicUrl: null, acmeEmail: null, require2fa: false, defaultTimezone: null });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "instance_settings.update", actor: "owner1" }));
  });

  it("only patches the fields present in the body", async () => {
    const { ctrl, settings } = make({ apiEnabled: true, apiAllowedIps: [] });
    await ctrl.updateSettings(OWNER, { apiEnabled: false });
    expect(settings.update).toHaveBeenCalledWith({ apiEnabled: false });
  });

  it("sets publicUrl + acmeEmail (onboarding basics)", async () => {
    const { ctrl, settings } = make({ apiEnabled: true, apiAllowedIps: [] });
    const res = await ctrl.updateSettings(OWNER, { publicUrl: "https://hub.example.com", acmeEmail: "ops@example.com" });
    expect(settings.update).toHaveBeenCalledWith({ publicUrl: "https://hub.example.com", acmeEmail: "ops@example.com" });
    expect(res).toMatchObject({ publicUrl: "https://hub.example.com", acmeEmail: "ops@example.com" });
  });

  it("sets and clears the hub default time zone, and reports it", async () => {
    const { ctrl, settings } = make({ apiEnabled: true, apiAllowedIps: [] });
    const set = await ctrl.updateSettings(OWNER, { defaultTimezone: "Europe/Istanbul" });
    expect(settings.update).toHaveBeenCalledWith({ defaultTimezone: "Europe/Istanbul" });
    expect(set).toMatchObject({ defaultTimezone: "Europe/Istanbul" });
    const cleared = await ctrl.updateSettings(OWNER, { defaultTimezone: null });
    expect(settings.update).toHaveBeenLastCalledWith({ defaultTimezone: null });
    expect(cleared).toMatchObject({ defaultTimezone: null });
  });

  it("getSettings reports the stored hub default time zone", async () => {
    const { ctrl } = make({ apiEnabled: true, apiAllowedIps: [], defaultTimezone: "Europe/Istanbul" });
    expect(await ctrl.getSettings(OWNER, REQ)).toMatchObject({ defaultTimezone: "Europe/Istanbul" });
  });

  it("the settings schema accepts IANA zones and rejects anything else with a 400-able error", () => {
    expect(UpdateInstanceSettingsSchema.safeParse({ defaultTimezone: "Asia/Tokyo" }).success).toBe(true);
    expect(UpdateInstanceSettingsSchema.safeParse({ defaultTimezone: null }).success).toBe(true);
    expect(UpdateInstanceSettingsSchema.safeParse({ defaultTimezone: "Mars/Base" }).success).toBe(false);
    expect(UpdateInstanceSettingsSchema.safeParse({ defaultTimezone: "+03:00" }).success).toBe(false);
  });

  it("clears publicUrl + acmeEmail when the owner submits empty strings (falsy → null)", async () => {
    const { ctrl, settings } = make({ apiEnabled: true, apiAllowedIps: [], publicUrl: "https://old", acmeEmail: "old@x.co" });
    await ctrl.updateSettings(OWNER, { publicUrl: "", acmeEmail: "" });
    expect(settings.update).toHaveBeenCalledWith({ publicUrl: null, acmeEmail: null });
  });

  it("getUpdate delegates to UpdateService.getStatus", async () => {
    const { ctrl, update } = make({ apiEnabled: true, apiAllowedIps: [] });
    const out = await ctrl.getUpdate();
    expect(update.getStatus).toHaveBeenCalled();
    expect(out).toMatchObject({ current: "0.0.0-dev", updateAvailable: false, latest: null });
  });

  it("every update status carries the update helper's own version, and opening the panel lets the hub look at it (background, never awaited)", async () => {
    const { ctrl, converge } = make({ apiEnabled: true, apiAllowedIps: [] });
    (converge.reconcileIfStale as jest.Mock).mockImplementation(() => new Promise(() => undefined));
    const got = await ctrl.getUpdate();
    expect(got).toMatchObject({ updater: { version: "0.1.0-beta.17", behind: true, state: "behind" } });
    expect(converge.reconcileIfStale).toHaveBeenCalledTimes(1);
    expect(await ctrl.checkUpdate()).toMatchObject({ updater: { behind: true } });
    expect(await ctrl.setUpdate(OWNER, { autoUpdate: false })).toMatchObject({ updater: { state: "behind" } });
  });

  it("getUpdate kicks refreshIfStale with the status' lastCheckedAt AFTER getStatus, without waiting for it", async () => {
    const { ctrl, update } = make({ apiEnabled: true, apiAllowedIps: [] });
    const order: string[] = [];
    (update.getStatus as jest.Mock).mockImplementation(async () => {
      order.push("getStatus");
      return { current: "0.0.0-dev", lastCheckedAt: "2026-11-15T10:00:00.000Z" };
    });
    // a refresh that never settles: the handler must still return (it is fire-and-forget, not awaited)
    (update.refreshIfStale as jest.Mock).mockImplementation(() => {
      order.push("refreshIfStale");
      return new Promise(() => undefined);
    });
    const out = await ctrl.getUpdate();
    expect(order).toEqual(["getStatus", "refreshIfStale"]);
    expect(update.refreshIfStale).toHaveBeenCalledWith("2026-11-15T10:00:00.000Z");
    expect(out).toMatchObject({ current: "0.0.0-dev" });
  });

  it("setUpdate persists channel + autoUpdate, audits, and returns the status (no remote fetch)", async () => {
    const { ctrl, settings, audit, update } = make({ apiEnabled: true, apiAllowedIps: [] });
    const out = await ctrl.setUpdate(OWNER, { autoUpdate: true, updateChannel: "beta" });
    expect(settings.update).toHaveBeenCalledWith({ autoUpdate: true, updateChannel: "beta" });
    expect(update.checkRemote).not.toHaveBeenCalled(); // PATCH is fast — never fetches
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "instance_update.settings", actor: "owner1" }));
    expect(out).toMatchObject({ channel: "stable" }); // getStatus() shape
  });

  it("setUpdate stores updateChannel: null as the non-null \"auto\" sentinel (reset to automatic)", async () => {
    const { ctrl, settings } = make({ apiEnabled: true, apiAllowedIps: [] });
    await ctrl.setUpdate(OWNER, { updateChannel: null });
    expect(settings.update).toHaveBeenCalledWith({ updateChannel: "auto" });
  });

  it("setUpdate only patches the fields present in the body", async () => {
    const { ctrl, settings } = make({ apiEnabled: true, apiAllowedIps: [] });
    await ctrl.setUpdate(OWNER, { autoUpdate: false });
    expect(settings.update).toHaveBeenCalledWith({ autoUpdate: false });
  });

  it("checkUpdate triggers a remote re-check then returns the fresh status", async () => {
    const { ctrl, update } = make({ apiEnabled: true, apiAllowedIps: [] });
    const out = await ctrl.checkUpdate();
    expect(update.checkRemote).toHaveBeenCalled();
    expect(update.getStatus).toHaveBeenCalled();
    expect(out).toMatchObject({ current: "0.0.0-dev" });
  });

  it("every update status carries the half-finished update the helper reported (null when none), for the panel's Finish update", async () => {
    const { ctrl, updater } = make({ apiEnabled: true, apiAllowedIps: [] });
    expect(await ctrl.getUpdate()).toMatchObject({ halfUpdate: null });
    (updater.getHalfUpdate as jest.Mock).mockResolvedValue({ envVersion: "0.2.0", runningVersion: "0.1.0" });
    expect(await ctrl.getUpdate()).toMatchObject({ halfUpdate: { envVersion: "0.2.0", runningVersion: "0.1.0" } });
    expect(await ctrl.checkUpdate()).toMatchObject({ halfUpdate: { envVersion: "0.2.0" } });
  });

  it("applyUpdate delegates to the updater, audits on start, and returns the result", async () => {
    const { ctrl, updater, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    const out = await ctrl.applyUpdate(OWNER, {});
    expect(updater.requestUpdate).toHaveBeenCalledWith({ actor: "owner1", auto: false, force: false });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "instance_update.apply", actor: "owner1" }));
    expect(out).toEqual({ status: "started", targetVersion: "0.2.0" });
  });

  it("refreshUpdater starts the converge, audits the owner's click only when something started, and returns the helper's view", async () => {
    const { ctrl, converge, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    const out = await ctrl.refreshUpdater(OWNER);
    expect(converge.refreshNow).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith({ actor: "owner1", action: "instance_update.updater_refresh", target: "singleton" });
    expect(out).toMatchObject({ status: "started", updater: { version: "0.1.0-beta.17" } });
    (audit.log as jest.Mock).mockClear();
    for (const status of ["in-progress", "current", "unavailable"]) {
      (converge.refreshNow as jest.Mock).mockResolvedValueOnce(status);
      expect(await ctrl.refreshUpdater(OWNER)).toMatchObject({ status });
    }
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("the refresh route is guarded like every other instance route: session + instance owner only", () => {
    const guards = Reflect.getMetadata("__guards__", InstanceSettingsController) as unknown[];
    expect(guards.map((g) => (g as { name: string }).name)).toEqual(expect.arrayContaining(["JwtAuthGuard", "InstanceOwnerGuard"]));
    expect(Reflect.getMetadata("__guards__", InstanceSettingsController.prototype.refreshUpdater)).toBeUndefined(); // no weaker per-route override
  });

  it("applyUpdate maps an already-running update to a 409 (and does not audit)", async () => {
    const { ctrl, updater, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    (updater.requestUpdate as jest.Mock).mockResolvedValue({ status: "in-progress", targetVersion: "0.2.0" });
    await expect(ctrl.applyUpdate(OWNER, {})).rejects.toThrow(/already in progress/);
    expect(audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "instance_update.apply" }));
  });

  it("applyUpdate answers 409 migration-active with the list while work is in flight (and does not audit)", async () => {
    const { ctrl, updater, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    const item = { kind: "migration-run", id: "run1", label: "coolify.example.com", serverIds: ["s1"], teamId: "t1", since: "2026-11-27T10:00:00.000Z" };
    (updater.requestUpdate as jest.Mock).mockResolvedValue({ status: "held", targetVersion: "0.2.0", inFlight: [item] });
    const err = await ctrl.applyUpdate(OWNER, {}).catch((e) => e);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({ code: "migration-active", inFlight: [item] });
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("applyUpdate with force passes it on and audits the override with the list", async () => {
    const { ctrl, updater, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    const item = { kind: "migration-run", id: "run1", label: "coolify.example.com", serverIds: ["s1"], teamId: "t1", since: "2026-11-27T10:00:00.000Z" };
    (updater.requestUpdate as jest.Mock).mockResolvedValue({ status: "started", targetVersion: "0.2.0", overridden: [item] });
    await ctrl.applyUpdate(OWNER, { force: true, cutRestores: ["r1"] });
    expect(updater.requestUpdate).toHaveBeenCalledWith({ actor: "owner1", auto: false, force: true, cutRestores: ["r1"] });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "instance_update.apply" }));
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "instance_update.force", actor: "owner1", meta: { to: "0.2.0", inFlight: [{ kind: "migration-run", id: "run1", label: "coolify.example.com" }], count: 1 } }));
  });

  it("the update status carries the live in-flight list and the recorded hold only while it still holds", async () => {
    const { ctrl, update, updater } = make({ apiEnabled: true, apiAllowedIps: [] });
    const item = { kind: "cutover", id: "c1", label: "op1", serverIds: ["s1"], teamId: "t1", since: "2026-11-27T10:00:00.000Z" };
    (updater.listInFlight as jest.Mock).mockResolvedValue([item]);
    (updater.getHold as jest.Mock).mockResolvedValue({ since: "2026-11-27T09:00:00.000Z", checkedAt: "2026-11-27T10:00:00.000Z", items: [] });
    // no update waiting: the old hold is stale
    expect(await ctrl.getUpdate()).toMatchObject({ inFlight: [item], hold: null });
    (update.getStatus as jest.Mock).mockResolvedValue({ current: "0.1.0", latest: "0.1.1", channel: "stable", channelSource: "auto", updateAvailable: true, changelogUrl: null, autoUpdate: true, lastCheckedAt: null });
    expect(await ctrl.getUpdate()).toMatchObject({ inFlight: [item], hold: { since: "2026-11-27T09:00:00.000Z", items: [item] } });
    // the work ended: no hold shown even though a record exists
    (updater.listInFlight as jest.Mock).mockResolvedValue([]);
    expect(await ctrl.getUpdate()).toMatchObject({ inFlight: [], hold: null });
  });

  it("applyUpdate does not audit a no-op (up-to-date)", async () => {
    const { ctrl, updater, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    (updater.requestUpdate as jest.Mock).mockResolvedValue({ status: "up-to-date", targetVersion: "0.1.0" });
    const out = await ctrl.applyUpdate(OWNER, {});
    expect(out).toEqual({ status: "up-to-date", targetVersion: "0.1.0" });
    expect(audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "instance_update.apply" }));
  });

  it("streamUpdate returns an Observable of update progress", () => {
    const { ctrl } = make({ apiEnabled: true, apiAllowedIps: [] });
    expect(typeof ctrl.streamUpdate().subscribe).toBe("function");
  });
});

describe("InstanceSettingsController — OIDC config", () => {
  it("getOidc and updateOidc return the redirect URI to register at the provider", async () => {
    const { ctrl } = make({ apiEnabled: true, apiAllowedIps: [] }, { env: { HUB_PUBLIC_URL: "https://panel.example.com/", WEB_PUBLIC_URL: "https://panel.example.com" } });
    expect((await ctrl.getOidc()).redirectUri).toBe("https://panel.example.com/auth/oidc/callback");
    expect((await ctrl.updateOidc(OWNER, {})).redirectUri).toBe("https://panel.example.com/auth/oidc/callback");
  });

  it("getOidc returns the config with clientSecretSet, never the secret itself", async () => {
    const { ctrl } = make({
      apiEnabled: true,
      apiAllowedIps: [],
      oidcEnabled: true,
      oidcIssuer: "https://idp.example.com",
      oidcClientId: "cid",
      oidcClientSecretEnc: "ENC(shh)",
      oidcAllowedDomains: ["corp.io"],
    });
    const res = await ctrl.getOidc();
    expect(res).toEqual({
      oidcEnabled: true,
      oidcIssuer: "https://idp.example.com",
      oidcClientId: "cid",
      oidcAllowedDomains: ["corp.io"],
      clientSecretSet: true,
      redirectUri: "http://localhost:3001/api/auth/oidc/callback",
    });
    expect(Object.keys(res)).not.toContain("oidcClientSecretEnc"); // secret never surfaced
  });

  it("updateOidc encrypts the client secret, normalizes domains, persists and audits (secret not logged)", async () => {
    const { ctrl, settings, audit, crypto } = make({ apiEnabled: true, apiAllowedIps: [] });
    const res = await ctrl.updateOidc(OWNER, {
      oidcEnabled: true,
      oidcIssuer: "https://idp.example.com",
      oidcClientId: "cid",
      oidcClientSecret: "topsecret",
      oidcAllowedDomains: ["Corp.IO", "  ", "sub.corp.io"],
    });
    expect(crypto.encrypt).toHaveBeenCalledWith("topsecret");
    expect(settings.update).toHaveBeenCalledWith(
      expect.objectContaining({
        oidcEnabled: true,
        oidcIssuer: "https://idp.example.com",
        oidcClientId: "cid",
        oidcClientSecretEnc: "ENC(topsecret)",
        oidcAllowedDomains: ["corp.io", "sub.corp.io"],
      }),
    );
    expect(res.clientSecretSet).toBe(true);
    // The audit entry (and the returned view) must not carry the plaintext or the ciphertext.
    const auditArg = (audit.log as jest.Mock).mock.calls[0][0];
    expect(JSON.stringify(auditArg)).not.toContain("topsecret");
    expect(JSON.stringify(res)).not.toContain("topsecret");
    expect(res).not.toHaveProperty("oidcClientSecretEnc");
  });

  it("does NOT re-encrypt when the secret is omitted (preserves the stored one)", async () => {
    const { ctrl, settings, crypto } = make({
      apiEnabled: true,
      apiAllowedIps: [],
      oidcEnabled: true,
      oidcIssuer: "https://idp.example.com",
      oidcClientId: "cid",
      oidcClientSecretEnc: "ENC(existing)",
    });
    await ctrl.updateOidc(OWNER, { oidcAllowedDomains: ["corp.io"] });
    expect(crypto.encrypt).not.toHaveBeenCalled();
    expect(settings.update).toHaveBeenCalledWith(expect.not.objectContaining({ oidcClientSecretEnc: expect.anything() }));
  });

  it("rejects enabling SSO without a full issuer + clientId + secret", async () => {
    const { ctrl, settings } = make({ apiEnabled: true, apiAllowedIps: [] });
    await expect(ctrl.updateOidc(OWNER, { oidcEnabled: true, oidcIssuer: "https://idp.example.com", oidcClientId: "cid" })).rejects.toThrow(/required to enable/);
    expect(settings.update).not.toHaveBeenCalled();
  });

  it("rejects a private/loopback issuer URL (SSRF guard)", async () => {
    const { ctrl, settings } = make({ apiEnabled: true, apiAllowedIps: [] });
    mockAssertSafeUrl.mockRejectedValueOnce(new Error("blocked address"));
    await expect(ctrl.updateOidc(OWNER, { oidcIssuer: "http://10.0.0.1" })).rejects.toThrow(/not allowed/);
    expect(settings.update).not.toHaveBeenCalled();
  });

  it("clears issuer/clientId when the owner submits empty strings (falsy → null)", async () => {
    const { ctrl, settings } = make({
      apiEnabled: true,
      apiAllowedIps: [],
      oidcIssuer: "https://old.example.com",
      oidcClientId: "old",
    });
    await ctrl.updateOidc(OWNER, { oidcIssuer: "", oidcClientId: "" });
    expect(settings.update).toHaveBeenCalledWith(expect.objectContaining({ oidcIssuer: null, oidcClientId: null }));
  });

  it("carries no edition gate on getOidc + updateOidc (basic OIDC is free); branding stays Pro", () => {
    expect(Reflect.getMetadata(REQUIRE_EDITION, InstanceSettingsController.prototype.getOidc)).toBeUndefined();
    expect(Reflect.getMetadata(REQUIRE_EDITION, InstanceSettingsController.prototype.updateOidc)).toBeUndefined();
    expect(Reflect.getMetadata(REQUIRE_EDITION, InstanceSettingsController.prototype.updateBranding)).toBe("pro");
  });
});

describe("InstanceSettingsController — license", () => {
  it("getLicense returns the LicenseService status", async () => {
    const { ctrl, license } = make({ apiEnabled: true, apiAllowedIps: [] });
    (license.status as jest.Mock).mockReturnValue({ plan: "pro", valid: true, expiresAt: "2027-01-01T00:00:00.000Z", source: "db" });
    expect(await ctrl.getLicense()).toEqual({ plan: "pro", valid: true, expiresAt: "2027-01-01T00:00:00.000Z", source: "db" });
  });

  it("activating a valid token verifies, persists, refreshes and audits (token never logged)", async () => {
    const { ctrl, settings, license, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    await ctrl.updateLicense(OWNER, { token: "  signed.jwt.token  " });
    expect(license.verifyToken).toHaveBeenCalledWith("signed.jwt.token"); // trimmed
    expect(settings.update).toHaveBeenCalledWith({ licenseToken: "signed.jwt.token" });
    expect(license.refresh).toHaveBeenCalled();
    const auditArg = (audit.log as jest.Mock).mock.calls[0][0];
    expect(auditArg).toMatchObject({ action: "instance.license", actor: "owner1" });
    expect(JSON.stringify(auditArg)).not.toContain("signed.jwt.token");
  });

  it("rejects an invalid token with 400 and never persists it", async () => {
    const { ctrl, settings, license } = make({ apiEnabled: true, apiAllowedIps: [] });
    (license.verifyToken as jest.Mock).mockRejectedValueOnce(new Error("bad signature"));
    await expect(ctrl.updateLicense(OWNER, { token: "forged" })).rejects.toThrow(/invalid or expired/);
    expect(settings.update).not.toHaveBeenCalled();
    expect(license.refresh).not.toHaveBeenCalled();
  });

  it("an empty token clears the license (downgrade) without verifying", async () => {
    const { ctrl, settings, license } = make({ apiEnabled: true, apiAllowedIps: [] });
    await ctrl.updateLicense(OWNER, { token: "" });
    expect(license.verifyToken).not.toHaveBeenCalled();
    expect(settings.update).toHaveBeenCalledWith({ licenseToken: null });
    expect(license.refresh).toHaveBeenCalled();
  });

  it("license endpoints are NOT edition-gated (a Community instance can upgrade)", () => {
    expect(Reflect.getMetadata(REQUIRE_EDITION, InstanceSettingsController.prototype.getLicense)).toBeUndefined();
    expect(Reflect.getMetadata(REQUIRE_EDITION, InstanceSettingsController.prototype.updateLicense)).toBeUndefined();
  });
});

describe("InstanceSettingsController — telemetry", () => {
  it("getTelemetry returns the TelemetryService status", async () => {
    const { ctrl, telemetry } = make({ apiEnabled: true, apiAllowedIps: [] });
    const st = await ctrl.getTelemetry();
    expect(telemetry.status).toHaveBeenCalled();
    expect(st).toMatchObject({ enabled: true, forcedOff: false });
  });

  it("setTelemetry flips the owner toggle + audits the new value", async () => {
    const { ctrl, telemetry, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    await ctrl.setTelemetry(OWNER, { enabled: false });
    expect(telemetry.setEnabled).toHaveBeenCalledWith(false);
    const auditArg = (audit.log as jest.Mock).mock.calls[0][0];
    expect(auditArg).toMatchObject({ action: "instance.telemetry", actor: "owner1", meta: { enabled: false } });
  });

  it("sendTelemetry triggers a send and audits the outcome", async () => {
    const { ctrl, telemetry, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    const res = await ctrl.sendTelemetry(OWNER);
    expect(telemetry.sendNow).toHaveBeenCalled();
    expect(res).toEqual({ status: "sent" });
    expect((audit.log as jest.Mock).mock.calls[0][0]).toMatchObject({ action: "instance.telemetry_send" });
  });

  it("resetTelemetry replaces the hub identity", async () => {
    const { ctrl, telemetry, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    await ctrl.resetTelemetry(OWNER);
    expect(telemetry.resetIdentity).toHaveBeenCalled();
    expect((audit.log as jest.Mock).mock.calls[0][0]).toMatchObject({ action: "instance.telemetry_reset" });
  });

  it("the telemetry endpoints are owner-guarded by the class guards (session + InstanceOwnerGuard, not a PAT)", () => {
    // Guards are declared at class level, so every telemetry handler inherits JwtAuthGuard +
    // InstanceOwnerGuard — a non-owner or a PAT cannot reach GET/PATCH/POST /instance/telemetry.
    const guards = (Reflect.getMetadata("__guards__", InstanceSettingsController) ?? []).map((g: unknown) => (g as { name: string }).name);
    expect(guards).toEqual(expect.arrayContaining(["JwtAuthGuard", "InstanceOwnerGuard"]));
  });
});

describe("InstanceSettingsController — branding (white-label)", () => {
  it("is edition-gated to Pro (RequireEditionGuard is a class guard; Community → 403)", () => {
    expect(Reflect.getMetadata(REQUIRE_EDITION, InstanceSettingsController.prototype.updateBranding)).toBe("pro");
  });

  it("updateBranding maps a falsy field to null (clearable), passes real values, and audits", async () => {
    const { ctrl, settings, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    const out = await ctrl.updateBranding(OWNER, { name: "Acme", logoUrl: "", accentColor: "#112233", hidePoweredBy: true });
    expect(settings.update).toHaveBeenCalledWith(
      expect.objectContaining({ brandName: "Acme", brandLogoUrl: null, brandAccentColor: "#112233", brandHidePoweredBy: true }),
    );
    // untouched (undefined) fields must NOT appear in the patch
    expect((settings.update as jest.Mock).mock.calls[0][0]).not.toHaveProperty("brandFaviconUrl");
    expect((audit.log as jest.Mock).mock.calls[0][0]).toMatchObject({ action: "instance.branding", actor: "owner1" });
    expect(out).toMatchObject({ name: "Acme" }); // returns the effective branding
  });
});

describe("InstanceSettingsController — email settings", () => {
  it("GET returns the view + effective source and never a secret", async () => {
    const { ctrl } = make({ apiEnabled: true, apiAllowedIps: [] });
    const out = await ctrl.getMail();
    expect(out).toMatchObject({ provider: "smtp", hasPassword: true, effective: "db" });
    expect(JSON.stringify(out)).not.toMatch(/Enc"|"password"|"resendKey"/);
    expect(Object.keys(out)).not.toEqual(expect.arrayContaining(["password", "resendKey", "mailPassEnc"]));
  });

  it("PATCH persists via setMailSettings, refreshes the mailer, audits only the provider (no secret)", async () => {
    const { ctrl, settings, mail, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    await ctrl.updateMail(OWNER, { provider: "smtp", host: "h", password: "topsecret" });
    expect(settings.setMailSettings).toHaveBeenCalledWith({ provider: "smtp", host: "h", password: "topsecret" });
    expect(mail.refresh).toHaveBeenCalled();
    const logged = (audit.log as jest.Mock).mock.calls[0][0];
    expect(logged).toMatchObject({ action: "instance_settings.mail", actor: "owner1", meta: { provider: "smtp" } });
    expect(JSON.stringify(logged)).not.toContain("topsecret");
  });

  it("POST test-send forwards the address, returns ok/reason, audits without secrets", async () => {
    const { ctrl, mail, audit } = make({ apiEnabled: true, apiAllowedIps: [] });
    (mail.sendTest as jest.Mock).mockResolvedValueOnce({ ok: false, reason: "Invalid login: ***" });
    const out = await ctrl.testMail(OWNER, { to: "me@x.io" });
    expect(mail.sendTest).toHaveBeenCalledWith("me@x.io");
    expect(out).toEqual({ ok: false, reason: "Invalid login: ***" });
    expect((audit.log as jest.Mock).mock.calls[0][0]).toMatchObject({ action: "instance_settings.mail_test", meta: { ok: false } });
  });

  it("all mail endpoints inherit the owner guards (session + InstanceOwnerGuard)", () => {
    const guards = (Reflect.getMetadata("__guards__", InstanceSettingsController) ?? []).map((g: unknown) => (g as { name: string }).name);
    expect(guards).toEqual(expect.arrayContaining(["JwtAuthGuard", "InstanceOwnerGuard"]));
    // test-send must be a method on the guarded class (not a separate unguarded controller)
    expect(typeof InstanceSettingsController.prototype.testMail).toBe("function");
  });

  describe("DTO validation", () => {
    it("accepts a valid SMTP patch and Name <addr> from", () => {
      expect(UpdateMailSettingsSchema.safeParse({ provider: "smtp", host: "smtp.example.com", port: 587, secure: false, user: "u", password: "p", from: "Tugra <no-reply@example.com>" }).success).toBe(true);
    });
    it("rejects an unknown provider, out-of-range port, bad from and header-injection from", () => {
      expect(UpdateMailSettingsSchema.safeParse({ provider: "sendgrid" }).success).toBe(false);
      expect(UpdateMailSettingsSchema.safeParse({ port: 0 }).success).toBe(false);
      expect(UpdateMailSettingsSchema.safeParse({ port: 70000 }).success).toBe(false);
      expect(UpdateMailSettingsSchema.safeParse({ from: "not-an-email" }).success).toBe(false);
      expect(UpdateMailSettingsSchema.safeParse({ from: "Evil <a@b.co>\r\nBcc: x@y.z" }).success).toBe(false);
      expect(UpdateMailSettingsSchema.safeParse({ host: "bad host!" }).success).toBe(false);
    });
    it("allows clearing text fields with empty string / null", () => {
      expect(UpdateMailSettingsSchema.safeParse({ host: "", from: "", user: null, port: null }).success).toBe(true);
    });
    it("test-send requires a valid email", () => {
      expect(MailTestSchema.safeParse({ to: "me@x.io" }).success).toBe(true);
      expect(MailTestSchema.safeParse({ to: "nope" }).success).toBe(false);
    });
  });
});

describe("InstanceSettingsController — secrets key rotation (keyring)", () => {
  const proto = InstanceSettingsController.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  const meta = (fn: string) => ({
    path: Reflect.getMetadata("path", proto[fn]),
    method: Reflect.getMetadata("method", proto[fn]),
    code: Reflect.getMetadata("__httpCode__", proto[fn]),
    headers: (Reflect.getMetadata("__headers__", proto[fn]) ?? []) as { name: string; value: string }[],
  });
  const KID = "0123456789abcdef";

  it("the routes are session + owner guarded by the class guards, so a PAT or non-owner cannot reach them", () => {
    const guards = (Reflect.getMetadata("__guards__", InstanceSettingsController) ?? []).map((g: unknown) => (g as { name: string }).name);
    expect(guards).toEqual(expect.arrayContaining(["JwtAuthGuard", "InstanceOwnerGuard", "RequireEditionGuard"]));
    for (const fn of ["secretsKeyStatus", "rotateSecretsKey", "retireSecretsKey", "restoreSecretsKey"]) expect(typeof proto[fn]).toBe("function");
  });

  it("route shapes: rotate 202, retire/restore 200, every keyring response is no-store", () => {
    expect(meta("rotateSecretsKey")).toMatchObject({ path: "secrets-key/rotate", code: 202 });
    expect(meta("retireSecretsKey")).toMatchObject({ path: "secrets-key/keys/:keyId/retire", code: 200 });
    expect(meta("restoreSecretsKey")).toMatchObject({ path: "secrets-key/keys/:keyId/restore", code: 200 });
    for (const fn of ["secretsKeyStatus", "rotateSecretsKey", "retireSecretsKey", "restoreSecretsKey", "reencryptSecrets"]) {
      expect(meta(fn).headers).toContainEqual({ name: "Cache-Control", value: "no-store" });
    }
  });

  it("status comes from the keyring view; rotate/retire/restore delegate with the session user", async () => {
    const { ctrl, keyring } = make({ apiEnabled: true, apiAllowedIps: [] });
    expect(await ctrl.secretsKeyStatus()).toMatchObject({ downgradeSafe: true });
    expect(keyring.statusView).toHaveBeenCalled();
    const body = RotateSecretsKeySchema.parse({ expectedCurrentKeyId: KID });
    expect(await ctrl.rotateSecretsKey(OWNER, body)).toEqual({ keyId: KID, epoch: 1, reencryptStarted: true });
    expect(keyring.rotate).toHaveBeenCalledWith("owner1", { expectedCurrentKeyId: KID, target: "new-key", reencrypt: true });
    await ctrl.retireSecretsKey(OWNER, KID);
    expect(keyring.retire).toHaveBeenCalledWith("owner1", KID);
    await ctrl.restoreSecretsKey(OWNER, KID);
    expect(keyring.restore).toHaveBeenCalledWith("owner1", KID);
  });

  it("the rotate body is strict: defaults, only a 16-hex id, no extra keys, no key material accepted", () => {
    expect(RotateSecretsKeySchema.parse({ expectedCurrentKeyId: KID })).toEqual({ expectedCurrentKeyId: KID, target: "new-key", reencrypt: true });
    expect(RotateSecretsKeySchema.parse({ expectedCurrentKeyId: KID, target: "env-root", reencrypt: false })).toMatchObject({ target: "env-root", reencrypt: false });
    for (const bad of [{}, { expectedCurrentKeyId: "short" }, { expectedCurrentKeyId: "ZZZZZZZZZZZZZZZZ" }, { expectedCurrentKeyId: KID, target: "other" }, { expectedCurrentKeyId: KID, key: "abc" }, { expectedCurrentKeyId: KID, reencrypt: "yes" }]) {
      expect(RotateSecretsKeySchema.safeParse(bad).success).toBe(false);
    }
  });

  it(":keyId must be 16 lowercase hex chars", () => {
    expect(SecretsKeyIdParamSchema.safeParse(KID).success).toBe(true);
    for (const bad of ["", "xyz", KID.toUpperCase(), `${KID}0`, "../etc/passwd"]) expect(SecretsKeyIdParamSchema.safeParse(bad).success).toBe(false);
  });
});

describe("the update review", () => {
  it("asks for a wait or a start, and writes which of the two it was", async () => {
    const { ctrl, wait, audit, updater } = make({ apiEnabled: false, apiAllowedIps: [] });
    wait.request.mockResolvedValueOnce({ status: "waiting", targetVersion: "0.2.0" }).mockResolvedValueOnce({ status: "started", targetVersion: "0.2.0" }).mockResolvedValueOnce({ status: "in-progress", targetVersion: "0.2.0" });
    expect(await ctrl.applyUpdate(OWNER, { whenIdle: true })).toMatchObject({ status: "waiting" });
    await ctrl.applyUpdate(OWNER, { whenIdle: true });
    expect((audit.log as jest.Mock).mock.calls.map(([e]) => e.action)).toEqual(["instance_update.wait", "instance_update.apply"]);
    await expect(ctrl.applyUpdate(OWNER, { whenIdle: true })).rejects.toThrow("already in progress");
    expect(updater.requestUpdate).not.toHaveBeenCalled();
  });
  it("an update started by hand ends a wait; taking a wait back is written once", async () => {
    const { ctrl, wait, audit, updater } = make({ apiEnabled: false, apiAllowedIps: [] });
    (updater.requestUpdate as jest.Mock).mockResolvedValueOnce({ status: "started", targetVersion: "0.2.0" });
    await ctrl.applyUpdate(OWNER, { force: true });
    expect(wait.cancel).toHaveBeenCalledTimes(1);
    (audit.log as jest.Mock).mockClear();
    expect(await ctrl.cancelWaitingUpdate(OWNER)).toEqual({ cancelled: true });
    wait.cancel.mockResolvedValueOnce(false);
    expect(await ctrl.cancelWaitingUpdate(OWNER)).toEqual({ cancelled: false });
    expect(audit.log).toHaveBeenCalledTimes(1);
  });
  it("a record that does not exist is a 404", async () => {
    await expect(make({ apiEnabled: false, apiAllowedIps: [] }).ctrl.updateRun("nope")).rejects.toThrow("update not found");
  });
});
