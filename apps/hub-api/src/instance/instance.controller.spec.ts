import type { ConfigService } from "@nestjs/config";
import { InstanceController } from "./instance.controller";
import type { InstanceSettingsService } from "./instance-settings.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { MailService } from "../mail/mail.service";
import type { UpdateService } from "../update/update.service";

const memberVersion = { current: "0.1.0-beta.15", channel: "beta", latest: "0.1.0-beta.16", updateAvailable: true };
// The full owner status: everything beyond memberVersion must NOT reach a member.
const fullStatus = {
  ...memberVersion,
  channelSource: "auto",
  changelogUrl: null,
  autoUpdate: true,
  notice: null,
  checksEnabled: true,
  checkIntervalMin: 60,
  lastCheckedAt: "2026-11-15T10:00:00.000Z",
  lastCheckError: null,
};
const refreshIfStale = jest.fn();

function controllerWith(settings: Record<string, unknown>, setupCode?: string, mailConfigured = false, notAfter?: string, passkey: { id: string } | null = null): InstanceController {
  const config = { get: (k: string) => (k === "SETUP_CODE" ? setupCode : k === "SETUP_CODE_NOT_AFTER" ? notAfter : undefined) } as unknown as ConfigService;
  const update = { getStatus: jest.fn().mockResolvedValue(fullStatus), refreshIfStale } as unknown as UpdateService;
  return new InstanceController({ get: jest.fn().mockResolvedValue(settings) } as unknown as InstanceSettingsService, config, { isConfigured: () => mailConfigured } as unknown as MailService, update, { passkey: { findFirst: jest.fn().mockResolvedValue(passkey) } } as unknown as PrismaService);
}

// `edition` is env-authoritative (currentEdition() reads TUGRA_EDITION), NOT the DB column.
const ORIGINAL = process.env.TUGRA_EDITION;
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.TUGRA_EDITION;
  else process.env.TUGRA_EDITION = ORIGINAL;
});

describe("InstanceController", () => {
  it("reports initialized=false and the env edition before the first user is claimed", async () => {
    delete process.env.TUGRA_EDITION; // → community
    const res = await controllerWith({ initializedAt: null, allowRegistration: false }).status();
    expect(res).toEqual({ initialized: false, allowRegistration: false, edition: "community", ssoEnabled: false, setupCodeRequired: false, setupCodeExpired: false, hubPublicUrl: "", authProviders: { github: false, oidc: false, passkey: false }, mailConfigured: false });
  });

  it("reports initialized=true and the env edition (ignoring the inert DB column)", async () => {
    process.env.TUGRA_EDITION = "pro";
    // Even if the DB row said community, the env is authoritative:
    const res = await controllerWith({ initializedAt: new Date(), allowRegistration: true, edition: "community" }).status();
    expect(res).toEqual({ initialized: true, allowRegistration: true, edition: "pro", ssoEnabled: false, setupCodeRequired: false, setupCodeExpired: false, hubPublicUrl: "", authProviders: { github: false, oidc: false, passkey: false }, mailConfigured: false });
  });

  it("does not leak any other settings fields (only the public set)", async () => {
    const res = await controllerWith({
      initializedAt: new Date(),
      allowRegistration: false,
      acmeEmail: "secret@x.io",
      apiAllowedIps: ["10.0.0.1"],
      publicUrl: "https://internal",
      oidcClientSecretEnc: "ENC(shh)",
    }).status();
    expect(Object.keys(res).sort()).toEqual(["allowRegistration", "authProviders", "edition", "hubPublicUrl", "initialized", "mailConfigured", "setupCodeExpired", "setupCodeRequired", "ssoEnabled"]);
  });

  it("setupCodeExpired says the code is past SETUP_CODE_NOT_AFTER, only while the owner is still to be claimed (never the code or the time)", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    expect((await controllerWith({ initializedAt: null, allowRegistration: false }, "abcd1234", false, past).status()).setupCodeExpired).toBe(true);
    expect((await controllerWith({ initializedAt: null, allowRegistration: false }, "abcd1234", false, future).status()).setupCodeExpired).toBe(false);
    expect((await controllerWith({ initializedAt: null, allowRegistration: false }, "abcd1234").status()).setupCodeExpired).toBe(false);
    expect((await controllerWith({ initializedAt: new Date(), allowRegistration: false }, "abcd1234", false, past).status()).setupCodeExpired).toBe(false);
  });

  it("setupCodeRequired is true only when a SETUP_CODE is configured AND the instance is not yet initialized", async () => {
    // code set + fresh → required (the welcome form must ask for it)
    expect((await controllerWith({ initializedAt: null, allowRegistration: false }, "abcd1234").status()).setupCodeRequired).toBe(true);
    // code set but already initialized → no longer required
    expect((await controllerWith({ initializedAt: new Date(), allowRegistration: false }, "abcd1234").status()).setupCodeRequired).toBe(false);
    // no code configured → never required
    expect((await controllerWith({ initializedAt: null, allowRegistration: false }).status()).setupCodeRequired).toBe(false);
  });

  it("says that passkey sign-in can be offered once an account has one, and nothing about whose it is", async () => {
    const res = await controllerWith({ initializedAt: new Date(), allowRegistration: false }, undefined, false, undefined, { id: "pk1" }).status();
    expect(res.authProviders).toEqual({ github: false, oidc: false, passkey: true });
  });

  it("never exposes the setup code itself — only the boolean", async () => {
    const res = await controllerWith({ initializedAt: null, allowRegistration: false }, "supersecretcode").status();
    expect(JSON.stringify(res)).not.toContain("supersecretcode");
  });

  it.each(["community", "pro"])("ssoEnabled and authProviders.oidc are true on %s once OIDC is enabled + fully configured", async (ed) => {
    process.env.TUGRA_EDITION = ed;
    const configured = { initializedAt: new Date(), allowRegistration: false, oidcEnabled: true, oidcIssuer: "https://idp", oidcClientId: "cid", oidcClientSecretEnc: "ENC(x)" };
    const on = await controllerWith(configured).status();
    expect(on).toMatchObject({ edition: ed, ssoEnabled: true, authProviders: { oidc: true } });
    // Missing secret, or switched off → no button.
    for (const off of [{ oidcClientSecretEnc: null }, { oidcEnabled: false }]) {
      expect(await controllerWith({ ...configured, ...off }).status()).toMatchObject({ ssoEnabled: false, authProviders: { oidc: false } });
    }
  });

  it("GET version returns the member slice of the update status (session-guarded, not owner-only)", async () => {
    const ctrl = controllerWith({ initializedAt: new Date(), allowRegistration: false });
    refreshIfStale.mockClear();
    await expect(ctrl.version()).resolves.toEqual(memberVersion); // exactly the four member keys, nothing else
    expect(refreshIfStale).toHaveBeenCalledWith("2026-11-15T10:00:00.000Z"); // the stale kick runs on the member path too
    // The route is guarded by the session guard only (any member), never by the owner guard.
    const guards = Reflect.getMetadata("__guards__", ctrl.version) as unknown[];
    expect(guards.map((g) => (g as { name: string }).name)).toEqual(["JwtAuthGuard"]);
    // The public status route stays unguarded.
    expect(Reflect.getMetadata("__guards__", ctrl.status)).toBeUndefined();
  });

  it("mailConfigured mirrors MailService.isConfigured() and is a bare boolean", async () => {
    const settings = { initializedAt: new Date(), allowRegistration: false };
    expect((await controllerWith(settings, undefined, true).status()).mailConfigured).toBe(true);
    expect((await controllerWith(settings, undefined, false).status()).mailConfigured).toBe(false);
  });
});
