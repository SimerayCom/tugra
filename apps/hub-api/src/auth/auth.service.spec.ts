import { HttpException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import * as argon2 from "argon2";
import { authenticator } from "otplib";
import { AuthService } from "./auth.service";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { CryptoService } from "../crypto/crypto.service";
import { TotpService } from "./totp.service";
import { AuditService } from "../audit/audit.service";
import { MailService } from "../mail/mail.service";
import { InstanceSettingsService } from "../instance/instance-settings.service";
import { UpdateProfileSchema } from "./dto/auth.schemas";

/**
 * Register, reset, change-password and provider sign-in hash a password at the production cost (64 MB, 3 passes, 4 lanes). 27 tests here
 * do that: 31-63 ms each on an idle machine against 1-5 ms for the rest, but over 5 s on a loaded CI host. The hash stays a real argon2id
 * one, only cheaper; what the service asked for is checked after every test, so a weaker setting in the service still fails.
 */
jest.mock("argon2", () => {
  const real = jest.requireActual<typeof import("argon2")>("argon2");
  return {
    ...real,
    hash: jest.fn((password: string, options?: import("argon2").Options) => real.hash(password, { ...options, memoryCost: 1024, timeCost: 1, parallelism: 1 })),
  };
});
const serviceHash = argon2.hash as unknown as jest.Mock;
afterEach(() => {
  const asked = serviceHash.mock.calls.map(([, options]) => options);
  serviceHash.mockClear();
  // Exactly this: no cost of its own, so the library defaults (pinned below) apply.
  for (const options of asked) expect(options).toEqual({ type: argon2.argon2id });
});

/** A stored hash for a fixture; argon2.verify reads the cost from the hash, so the code under test checks it as it checks any other. */
const fixtureHash = (password: string): Promise<string> =>
  jest.requireActual<typeof import("argon2")>("argon2").hash(password, { type: argon2.argon2id, memoryCost: 1024, timeCost: 1, parallelism: 1 });

it("argon2's default cost, which the service relies on, is 64 MB, 3 passes and 4 lanes", () => {
  const digest = (cost: string) => `$argon2id$v=19$${cost}$c29tZXNhbHRzb21lc2FsdA$${"A".repeat(43)}`;
  expect(argon2.needsRehash(digest("m=65536,t=3,p=4"))).toBe(false);
  expect(argon2.needsRehash(digest("m=1024,t=1,p=1"))).toBe(true);
});

class FakeRedis {
  private kv = new Map<string, string>();
  private sets = new Map<string, Set<string>>();
  async set(k: string, v: string): Promise<void> {
    this.kv.set(k, v);
  }
  async get(k: string): Promise<string | null> {
    return this.kv.get(k) ?? null;
  }
  /** Simulate TTL expiry of every key with this prefix. */
  expirePrefix(prefix: string): void {
    for (const k of [...this.kv.keys()]) if (k.startsWith(prefix)) this.kv.delete(k);
  }
  async del(...keys: string[]): Promise<void> {
    for (const k of keys) {
      this.kv.delete(k);
      this.sets.delete(k);
    }
  }
  async incr(k: string): Promise<number> {
    const n = (Number(this.kv.get(k)) || 0) + 1;
    this.kv.set(k, String(n));
    return n;
  }
  async sadd(k: string, m: string): Promise<void> {
    if (!this.sets.has(k)) this.sets.set(k, new Set());
    this.sets.get(k)!.add(m);
  }
  async srem(k: string, ...members: string[]): Promise<void> {
    for (const m of members) this.sets.get(k)?.delete(m);
  }
  async smembers(k: string): Promise<string[]> {
    return [...(this.sets.get(k) ?? [])];
  }
  async expire(): Promise<void> {}
}

const config = {
  get: (key: string) =>
    key === "JWT_ACCESS_SECRET"
      ? "access-secret-aaaaaaaaaaaa"
      : key === "JWT_REFRESH_SECRET"
        ? "refresh-secret-bbbbbbbbbbbb"
        : undefined,
} as unknown as ConfigService;

const mail = { send: jest.fn().mockResolvedValue(true), isConfigured: () => true } as unknown as MailService;

/** Unless a test provides its own, no other account uses the address in a different letter case. */
function noCaseVariants<T extends Partial<PrismaService>>(prisma: T): T {
  const user = (prisma as { user?: { findMany?: unknown } }).user;
  if (user && !user.findMany) user.findMany = jest.fn().mockResolvedValue([]);
  return prisma;
}

function makeService(
  prisma: Partial<PrismaService> = {},
  // Default: a fresh instance (initializedAt null) → registration always allowed, so tests that don't care
  // about gating (login/2fa/reset/first-oauth) are unaffected. Gating tests pass a specific settings state.
  instanceSettings: { get: jest.Mock; update: jest.Mock } = {
    get: jest.fn().mockResolvedValue({ initializedAt: null, allowRegistration: false }),
    update: jest.fn().mockResolvedValue({}),
  },
  redis: FakeRedis = new FakeRedis(),
): AuthService {
  return new AuthService(
    noCaseVariants(prisma) as PrismaService,
    new JwtService({}),
    config,
    {} as CryptoService,
    {} as TotpService,
    { log: jest.fn() } as unknown as AuditService,
    redis as unknown as RedisService,
    mail,
    instanceSettings as unknown as InstanceSettingsService,
  );
}

describe("AuthService tokens", () => {
  it("issues an access + refresh pair", async () => {
    const svc = makeService();
    const pair = await svc.issueTokens("user-1");
    expect(pair.accessToken).toBeTruthy();
    expect(pair.refreshToken).toBeTruthy();
    expect(pair.accessToken).not.toBe(pair.refreshToken);
  });

  it("rotates the refresh token; a replay after the grace window revokes the whole family", async () => {
    const redis = new FakeRedis();
    const svc = makeService(undefined, undefined, redis);
    const first = await svc.issueTokens("user-1");

    const rotated = await svc.refresh(first.refreshToken);
    expect(rotated.refreshToken).not.toBe(first.refreshToken);

    redis.expirePrefix("rtused:"); // the race window is over
    await expect(svc.refresh(first.refreshToken)).rejects.toThrow(/reuse detected/);
    // Reuse detection revokes the whole family, so the rotated one dies too.
    await expect(svc.refresh(rotated.refreshToken)).rejects.toThrow();
  });

  it("a concurrent refresh with the same token (two tabs) gets no tokens and does not revoke the session", async () => {
    const svc = makeService();
    const first = await svc.issueTokens("user-1");
    const rotated = await svc.refresh(first.refreshToken);

    const raced = await svc.refresh(first.refreshToken).catch((e: { getResponse?: () => unknown }) => e.getResponse?.());
    expect(raced).toMatchObject({ code: "refresh_rotated" });
    // The winner's session is intact.
    await expect(svc.refresh(rotated.refreshToken)).resolves.toHaveProperty("refreshToken");
  });

  it("rejects a malformed refresh token", async () => {
    const svc = makeService();
    await expect(svc.refresh("not-a-jwt")).rejects.toThrow(
      /invalid refresh token/,
    );
  });
});

describe("AuthService login", () => {
  it("rejects a wrong password", async () => {
    const passwordHash = await fixtureHash("correct-horse");
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u1", email: "a@b.c", password: passwordHash, twoFaEnabled: false }) },
    } as unknown as PrismaService;

    const svc = makeService(prisma);
    await expect(svc.login("a@b.c", "wrong-password")).rejects.toThrow(
      /invalid credentials/,
    );
  });

  it("rejects an unknown email", async () => {
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const svc = makeService(prisma);
    await expect(svc.login("nope@b.c", "x")).rejects.toThrow(
      /invalid credentials/,
    );
  });
});

describe("AuthService 2FA recovery codes", () => {
  // Build a service with custom crypto/totp mocks (makeService uses empty stubs).
  function make2fa(prisma: Partial<PrismaService>, totpVerify: jest.Mock) {
    // the replay claim (conditional updateMany on the user row) succeeds unless a test says otherwise
    const user = { updateMany: jest.fn().mockResolvedValue({ count: 1 }), ...((prisma as { user?: object }).user ?? {}) };
    return new AuthService(
      { ...prisma, user } as unknown as PrismaService,
      new JwtService({}),
      config,
      { decrypt: () => "SECRET", encrypt: (s: string) => s, hmac: (d: string) => createHash("sha256").update(d).digest("hex"), hmacCandidates: (d: string) => [createHash("sha256").update(d).digest("hex")] } as unknown as CryptoService,
      { matchStep: (...a: unknown[]) => (totpVerify(...a) ? 1000 : null) } as unknown as TotpService,
      { log: jest.fn() } as unknown as AuditService,
      new FakeRedis() as unknown as RedisService,
      mail,
      { get: jest.fn(), update: jest.fn() } as unknown as InstanceSettingsService,
    );
  }

  it("enable2FA issues 10 recovery codes and stores their hashes (plaintext returned once)", async () => {
    const createMany = jest.fn().mockResolvedValue({ count: 10 });
    const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    const userUpdate = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u1", twoFaSecret: "enc", twoFaEnabled: false, twoFaEnrollVersion: 3 }) },
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) =>
        cb({ user: { updateMany: userUpdate }, twoFactorRecoveryCode: { deleteMany, createMany } }),
      ),
    } as unknown as PrismaService;
    const res = await make2fa(prisma, jest.fn().mockReturnValue(true)).enable2FA("u1", "123456");
    expect(res.recoveryCodes).toHaveLength(10);
    expect(userUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        // a conditional transition out of the pending enrollment that was verified (secret + version), counter never lowered
        where: expect.objectContaining({ id: "u1", twoFaEnabled: false, twoFaSecret: "enc", twoFaEnrollVersion: 3, OR: [{ twoFaLastStep: null }, { twoFaLastStep: { lt: 1000 } }] }),
        data: expect.objectContaining({ twoFaEnabled: true, twoFaLastStep: 1000 }),
      }),
    );
    expect(deleteMany).toHaveBeenCalledWith({ where: { userId: "u1" } });
    // stored rows are HASHES, never the plaintext codes
    const rows = createMany.mock.calls[0][0].data as { codeHash: string }[];
    expect(rows).toHaveLength(10);
    for (const r of rows) expect(r.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toContain(res.recoveryCodes[0]);
  });

  it("login falls back to a recovery code when TOTP fails, consumes it, and flags recoveryLow", async () => {
    const passwordHash = await fixtureHash("pw");
    const updateMany = jest.fn().mockResolvedValue({ count: 1 }); // the code matched + was consumed
    const count = jest.fn().mockResolvedValue(2); // 2 left → low
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u1", email: "a@b.c", password: passwordHash, twoFaEnabled: true, twoFaSecret: "enc" }) },
      twoFactorRecoveryCode: { updateMany, count },
    } as unknown as PrismaService;
    const res = await make2fa(prisma, jest.fn().mockReturnValue(false)).login("a@b.c", "pw", "AB12-CD34");
    expect(res).toMatchObject({ recoveryLow: true });
    expect((res as { tokens: unknown }).tokens).toBeTruthy();
    // consumed atomically: updateMany scoped to an UNUSED code
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId: "u1", usedAt: null }) }));
  });

  it("login rejects when TOTP fails AND the recovery code is invalid/already used", async () => {
    const passwordHash = await fixtureHash("pw");
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u1", email: "a@b.c", password: passwordHash, twoFaEnabled: true, twoFaSecret: "enc" }) },
      twoFactorRecoveryCode: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), count: jest.fn() },
    } as unknown as PrismaService;
    await expect(make2fa(prisma, jest.fn().mockReturnValue(false)).login("a@b.c", "pw", "WRONG-CODE")).rejects.toThrow(/2FA/);
  });

  it("login with a valid TOTP does NOT touch recovery codes", async () => {
    const passwordHash = await fixtureHash("pw");
    const updateMany = jest.fn();
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u1", email: "a@b.c", password: passwordHash, twoFaEnabled: true, twoFaSecret: "enc" }) },
      twoFactorRecoveryCode: { updateMany, count: jest.fn() },
    } as unknown as PrismaService;
    const res = await make2fa(prisma, jest.fn().mockReturnValue(true)).login("a@b.c", "pw", "123456");
    expect((res as { tokens: unknown }).tokens).toBeTruthy();
    expect((res as { recoveryLow?: true }).recoveryLow).toBeUndefined();
    expect(updateMany).not.toHaveBeenCalled();
  });

  const enabledUser = async () => ({
    id: "u1",
    email: "a@b.c",
    password: await fixtureHash("pw"),
    twoFaEnabled: true,
    twoFaSecret: "enc",
    twoFaEnrollVersion: 4,
  });
  // The sudo mutations run in ONE transaction with the factor claim: this is the transaction client they get.
  const sudoTx = (over: Record<string, unknown> = {}) => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: "u1" }]),
      user: {
        findUnique: jest.fn().mockResolvedValue({ twoFaEnabled: true, twoFaSecret: "enc", twoFaEnrollVersion: 4 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      twoFactorRecoveryCode: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        count: jest.fn().mockResolvedValue(9),
        deleteMany: jest.fn().mockResolvedValue({ count: 10 }),
        createMany: jest.fn().mockResolvedValue({ count: 10 }),
      },
      ...over,
    };
    return tx;
  };
  const prismaFor = async (tx: ReturnType<typeof sudoTx>) =>
    ({
      user: { findUnique: jest.fn().mockResolvedValue(await enabledUser()) },
      $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
    }) as unknown as PrismaService;

  it("disable2FA claims the factor and wipes the enrollment in ONE transaction, tied to the verified enrollment version", async () => {
    const tx = sudoTx();
    const prisma = await prismaFor(tx);
    await make2fa(prisma, jest.fn().mockReturnValue(true)).disable2FA("u1", "pw", "123456");
    expect(prisma.$transaction as jest.Mock).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw).toHaveBeenCalled(); // the user row is locked FOR UPDATE first
    // the factor claim (TOTP step) pins the enrollment...
    expect(tx.user.updateMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ where: expect.objectContaining({ id: "u1", twoFaEnabled: true, twoFaSecret: "enc", twoFaEnrollVersion: 4 }) }));
    // ...and so does the disable itself
    expect(tx.user.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { id: "u1", twoFaEnabled: true, twoFaSecret: "enc", twoFaEnrollVersion: 4 },
        data: expect.objectContaining({ twoFaEnabled: false, twoFaSecret: null, twoFaEnabledAt: null }),
      }),
    );
    expect(tx.twoFactorRecoveryCode.deleteMany).toHaveBeenCalledWith({ where: { userId: "u1" } });
  });

  it("disable2FA also accepts a recovery code of THIS enrollment as the second factor", async () => {
    const tx = sudoTx();
    const prisma = await prismaFor(tx);
    await make2fa(prisma, jest.fn().mockReturnValue(false)).disable2FA("u1", "pw", "AB12-CD34");
    expect(tx.twoFactorRecoveryCode.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId: "u1", enrollmentVersion: 4, usedAt: null }) }));
    expect(tx.user.updateMany).toHaveBeenCalledTimes(1); // the disable (a recovery code claims no TOTP step)
  });

  it("disable2FA that verified against an enrollment which has since changed does nothing", async () => {
    const tx = sudoTx({ user: { findUnique: jest.fn().mockResolvedValue({ twoFaEnabled: true, twoFaSecret: "enc", twoFaEnrollVersion: 5 }), updateMany: jest.fn() } });
    const prisma = await prismaFor(tx);
    await expect(make2fa(prisma, jest.fn().mockReturnValue(true)).disable2FA("u1", "pw", "123456")).rejects.toThrow(/changed while this request was running/);
    expect(tx.user.updateMany).not.toHaveBeenCalled();
    expect(tx.twoFactorRecoveryCode.deleteMany).not.toHaveBeenCalled();
  });

  it("disable2FA rejects a wrong password (before touching 2FA state)", async () => {
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(await enabledUser()) } } as unknown as PrismaService;
    await expect(make2fa(prisma, jest.fn().mockReturnValue(true)).disable2FA("u1", "WRONG", "123456")).rejects.toThrow(/password is incorrect/);
  });

  it("disable2FA rejects an invalid 2FA code and changes nothing", async () => {
    const tx = sudoTx({ twoFactorRecoveryCode: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), count: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() } });
    const prisma = await prismaFor(tx);
    await expect(make2fa(prisma, jest.fn().mockReturnValue(false)).disable2FA("u1", "pw", "BAD-CODE")).rejects.toThrow(/2FA/);
    expect(tx.twoFactorRecoveryCode.deleteMany).not.toHaveBeenCalled();
  });

  it("disable2FA 400s when 2FA is not enabled", async () => {
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue({ id: "u1", password: await fixtureHash("pw"), twoFaEnabled: false }) } } as unknown as PrismaService;
    await expect(make2fa(prisma, jest.fn()).disable2FA("u1", "pw", "123456")).rejects.toThrow(/not enabled/);
  });

  it("regenerateRecoveryCodes claims the factor and replaces the codes in one transaction, scoped to the enrollment", async () => {
    const tx = sudoTx();
    const prisma = await prismaFor(tx);
    const res = await make2fa(prisma, jest.fn().mockReturnValue(true)).regenerateRecoveryCodes("u1", "pw", "123456");
    expect(res.recoveryCodes).toHaveLength(10);
    expect(prisma.$transaction as jest.Mock).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw).toHaveBeenCalled(); // replacements serialise on the locked user row
    expect(tx.twoFactorRecoveryCode.deleteMany).toHaveBeenCalledWith({ where: { userId: "u1" } });
    const rows = tx.twoFactorRecoveryCode.createMany.mock.calls[0][0].data as { codeHash: string; enrollmentVersion: number }[];
    for (const r of rows) {
      expect(r.codeHash).toMatch(/^[0-9a-f]{64}$/); // stored hashed, never plaintext
      expect(r.enrollmentVersion).toBe(4); // scoped to the verified enrollment
    }
    expect(JSON.stringify(rows)).not.toContain(res.recoveryCodes[0]);
  });

  it("regenerateRecoveryCodes against an enrollment that was replaced meanwhile replaces nothing", async () => {
    const tx = sudoTx({ user: { findUnique: jest.fn().mockResolvedValue({ twoFaEnabled: false, twoFaSecret: null, twoFaEnrollVersion: 5 }), updateMany: jest.fn() } });
    const prisma = await prismaFor(tx);
    await expect(make2fa(prisma, jest.fn().mockReturnValue(true)).regenerateRecoveryCodes("u1", "pw", "123456")).rejects.toThrow(/changed while this request was running/);
    expect(tx.twoFactorRecoveryCode.deleteMany).not.toHaveBeenCalled();
    expect(tx.twoFactorRecoveryCode.createMany).not.toHaveBeenCalled();
  });

  it("recoveryCodesStatus counts the unused codes of the live enrollment", async () => {
    const count = jest.fn().mockResolvedValue(7);
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue({ twoFaEnrollVersion: 4 }) }, twoFactorRecoveryCode: { count } } as unknown as PrismaService;
    expect(await make2fa(prisma, jest.fn()).recoveryCodesStatus("u1")).toEqual({ remaining: 7 });
    expect(count).toHaveBeenCalledWith({ where: { userId: "u1", enrollmentVersion: 4, usedAt: null } });
  });
});

describe("AuthService.updateProfile", () => {
  const me = { id: "u1", email: "a@b.c", name: "Old", twoFaEnabled: false, emailVerified: true, uiMode: "fleet", password: "h" };

  it("updates the display name", async () => {
    const update = jest.fn().mockResolvedValue({ ...me, name: "New" });
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(me), update } } as unknown as PrismaService;
    const res = await makeService(prisma).updateProfile("u1", { name: "New" });
    expect(res.name).toBe("New");
    expect(update).toHaveBeenCalledWith({ where: { id: "u1" }, data: { name: "New" } });
  });

  it("switches the UI mode and exposes it on the public user", async () => {
    const update = jest.fn().mockResolvedValue({ ...me, uiMode: "home" });
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(me), update } } as unknown as PrismaService;
    const res = await makeService(prisma).updateProfile("u1", { uiMode: "home" });
    expect(res.uiMode).toBe("home");
    expect(update).toHaveBeenCalledWith({ where: { id: "u1" }, data: { uiMode: "home" } });
  });

  it("sets the user's own time zone and reports it as the effective one", async () => {
    const update = jest.fn().mockResolvedValue({ ...me, timezone: "Asia/Tokyo" });
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(me), update } } as unknown as PrismaService;
    const res = await makeService(prisma).updateProfile("u1", { timezone: "Asia/Tokyo" });
    expect(update).toHaveBeenCalledWith({ where: { id: "u1" }, data: { timezone: "Asia/Tokyo" } });
    expect(res).toMatchObject({ timezone: "Asia/Tokyo", effectiveTimezone: "Asia/Tokyo" });
  });

  it("clearing the zone (null) falls back to the hub default, then UTC", async () => {
    const update = jest.fn().mockResolvedValue({ ...me, timezone: null });
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue({ ...me, timezone: "Asia/Tokyo" }), update } } as unknown as PrismaService;
    const withHub = makeService(prisma, { get: jest.fn().mockResolvedValue({ defaultTimezone: "Europe/Istanbul" }), update: jest.fn() });
    const res = await withHub.updateProfile("u1", { timezone: null });
    expect(update).toHaveBeenCalledWith({ where: { id: "u1" }, data: { timezone: null } });
    expect(res).toMatchObject({ timezone: null, effectiveTimezone: "Europe/Istanbul" });
    const noHub = makeService(prisma, { get: jest.fn().mockResolvedValue({ defaultTimezone: null }), update: jest.fn() });
    expect((await noHub.updateProfile("u1", { timezone: null })).effectiveTimezone).toBe("UTC");
  });

  it("me() reports own zone ?? hub default ?? UTC", async () => {
    const find = (tz: string | null) => ({ user: { findUnique: jest.fn().mockResolvedValue({ ...me, timezone: tz }) } }) as unknown as PrismaService;
    const hub = (tz: string | null) => ({ get: jest.fn().mockResolvedValue({ defaultTimezone: tz }), update: jest.fn() });
    expect(await makeService(find("Asia/Tokyo"), hub("Europe/Istanbul")).me("u1")).toMatchObject({ timezone: "Asia/Tokyo", effectiveTimezone: "Asia/Tokyo" });
    expect(await makeService(find("Asia/Tokyo"), hub("Europe/Istanbul")).me("u1")).toMatchObject({ hubTimezone: "Europe/Istanbul" });
    expect(await makeService(find(null), hub("Europe/Istanbul")).me("u1")).toMatchObject({ timezone: null, effectiveTimezone: "Europe/Istanbul" });
    expect(await makeService(find(null), hub(null)).me("u1")).toMatchObject({ timezone: null, effectiveTimezone: "UTC", hubTimezone: "UTC" });
  });

  it("the profile schema validates the zone (IANA only, null allowed) and counts it as an update", () => {
    expect(UpdateProfileSchema.safeParse({ timezone: "Europe/Istanbul" }).success).toBe(true);
    expect(UpdateProfileSchema.safeParse({ timezone: null }).success).toBe(true);
    expect(UpdateProfileSchema.safeParse({ timezone: "Not/AZone" }).success).toBe(false);
    expect(UpdateProfileSchema.safeParse({}).success).toBe(false);
  });

  it("requires the current password to change the email (sudo re-auth)", async () => {
    const passwordHash = await fixtureHash("pw");
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ ...me, password: passwordHash }), update: jest.fn() },
    } as unknown as PrismaService;
    // Missing or wrong current password → rejected before anything is written.
    await expect(makeService(prisma).updateProfile("u1", { email: "new@x.c" })).rejects.toThrow(/current password/);
    await expect(
      makeService(prisma).updateProfile("u1", { email: "new@x.c", currentPassword: "wrong" }),
    ).rejects.toThrow(/current password/);
  });

  it("rejects an email already used by someone else", async () => {
    const passwordHash = await fixtureHash("pw");
    const meWithPw = { ...me, password: passwordHash };
    const findUnique = jest.fn(({ where }: { where: { id?: string; email?: string } }) =>
      Promise.resolve(where.id ? meWithPw : where.email === "taken@x.c" ? { id: "other" } : null),
    );
    const prisma = { user: { findUnique, update: jest.fn() } } as unknown as PrismaService;
    await expect(
      makeService(prisma).updateProfile("u1", { email: "taken@x.c", currentPassword: "pw" }),
    ).rejects.toThrow(/already in use/);
  });
});

describe("AuthService.changePassword", () => {
  it("rejects when the current password is wrong", async () => {
    const passwordHash = await fixtureHash("correct-horse");
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue({ id: "u1", password: passwordHash }), update: jest.fn() } } as unknown as PrismaService;
    await expect(makeService(prisma).changePassword("u1", "wrong", "newpass1234")).rejects.toThrow(/current password/);
  });

  it("hashes and stores the new password when the current one is correct", async () => {
    const passwordHash = await fixtureHash("correct-horse");
    const update = jest.fn().mockResolvedValue({});
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue({ id: "u1", password: passwordHash }), update } } as unknown as PrismaService;
    await makeService(prisma).changePassword("u1", "correct-horse", "newpass1234");
    const data = update.mock.calls[0][0].data;
    expect(data.password).toBeTruthy();
    expect(data.password).not.toBe("newpass1234"); // stored hashed, not plaintext
  });
});

describe("AuthService session hardening", () => {
  it("locks an email out after too many failed attempts (per-email, IP-independent)", async () => {
    // Unknown email → no argon2 cost, but each miss still counts toward the lockout.
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(null) } } as unknown as PrismaService;
    const svc = makeService(prisma);
    // 10 misses trip the lock; the 11th attempt is refused with 423 BEFORE credentials are checked.
    for (let i = 0; i < 10; i++) {
      await expect(svc.login("ghost@x.io", "guess")).rejects.toThrow(/invalid credentials/);
    }
    try {
      await svc.login("ghost@x.io", "guess");
      throw new Error("expected a lockout");
    } catch (e) {
      expect((e as HttpException).getStatus()).toBe(423); // 423 Locked
    }
    // A DIFFERENT email is unaffected (lock is scoped per-email, not global).
    await expect(svc.login("someone-else@x.io", "guess")).rejects.toThrow(/invalid credentials/);
  });

  it("logoutAll revokes every session across all devices/families", async () => {
    const svc = makeService();
    const deviceA = await svc.issueTokens("u1");
    const deviceB = await svc.issueTokens("u1"); // a second, independent family
    const other = await svc.issueTokens("u2"); // a different user — must survive

    await svc.logoutAll("u1");

    await expect(svc.refresh(deviceA.refreshToken)).rejects.toThrow();
    await expect(svc.refresh(deviceB.refreshToken)).rejects.toThrow();
    // u2's session is untouched.
    const rotated = await svc.refresh(other.refreshToken);
    expect(rotated.refreshToken).toBeTruthy();
  });

  it("revokeOtherSessions kills every other device but hands the caller a fresh, working session", async () => {
    const svc = makeService();
    const here = await svc.issueTokens("u1");
    const elsewhere = await svc.issueTokens("u1");

    const fresh = await svc.revokeOtherSessions("u1");

    await expect(svc.refresh(here.refreshToken)).rejects.toThrow(); // the old token of this device is replaced too
    await expect(svc.refresh(elsewhere.refreshToken)).rejects.toThrow();
    expect((await svc.refresh(fresh.refreshToken)).refreshToken).toBeTruthy(); // the re-issued pair survives
  });

  it("changing the password revokes all existing sessions", async () => {
    const passwordHash = await fixtureHash("old-pass-1234");
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u1", password: passwordHash }), update: jest.fn().mockResolvedValue({}) },
    } as unknown as PrismaService;
    const svc = makeService(prisma);
    const session = await svc.issueTokens("u1");

    await svc.changePassword("u1", "old-pass-1234", "new-pass-5678");

    await expect(svc.refresh(session.refreshToken)).rejects.toThrow();
  });

  it("revokes even a LEGACY refresh token that carries no generation stamp (deploy-transition gap)", async () => {
    // A token minted before the generation mechanism: valid rt: entry, but its JWT has no `gen`
    // claim. It must still be caught by logout-all (revocation is by generation, not by an index
    // the token is missing from).
    const redis = new FakeRedis();
    const jwt = new JwtService({});
    const secret = "refresh-secret-bbbbbbbbbbbb"; // matches the shared config mock
    const svc = new AuthService(
      {} as PrismaService,
      jwt,
      config,
      {} as CryptoService,
      {} as TotpService,
      { log: jest.fn() } as unknown as AuditService,
      redis as unknown as RedisService,
      mail,
      { get: jest.fn(), update: jest.fn() } as unknown as InstanceSettingsService,
    );
    const legacy = async (jti: string) => {
      const token = await jwt.signAsync({ sub: "u1", jti, family: `fam-${jti}`, type: "refresh" }, { secret, expiresIn: 3600 });
      await redis.set(`rt:${jti}`, "u1");
      return token;
    };

    // Before any revocation a legacy token still works (gen absent ⇒ 0 == current 0).
    expect((await svc.refresh(await legacy("legacy-1"))).refreshToken).toBeTruthy();

    // After logout-all bumps the generation, a legacy token (gen 0 < 1) is refused.
    const stale = await legacy("legacy-2");
    await svc.logoutAll("u1");
    await expect(svc.refresh(stale)).rejects.toThrow(/session revoked/);
  });
});

describe("AuthService.register — registration gating", () => {
  function registerPrisma(opts: { firstUser?: boolean } = {}) {
    const userCreate = jest.fn().mockResolvedValue({ id: "u1", email: "a@x.io", name: null, emailVerified: false, twoFaEnabled: false, uiMode: "fleet" });
    const updateMany = jest.fn().mockResolvedValue({ count: opts.firstUser === false ? 0 : 1 });
    const invFind = jest.fn().mockResolvedValue(null);
    const teamCreate = jest.fn().mockResolvedValue({ id: "t1" });
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(null), create: userCreate },
      teamInvitation: { findFirst: invFind },
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) =>
        cb({
          user: { create: userCreate },
          team: { create: teamCreate },
          membership: { create: jest.fn().mockResolvedValue({}) },
          instanceSettings: { updateMany },
        }),
      ),
    } as unknown as PrismaService;
    return { prisma, userCreate, updateMany, invFind, teamCreate };
  }
  const settings = (over: Record<string, unknown>) => ({
    get: jest.fn().mockResolvedValue({ initializedAt: null, allowRegistration: false, ...over }),
    update: jest.fn().mockResolvedValue({}),
  });

  it("the FIRST user (initializedAt null) is allowed and becomes the instance owner", async () => {
    const { prisma, userCreate, updateMany } = registerPrisma();
    const svc = makeService(prisma, settings({ initializedAt: null }));
    jest.spyOn(svc, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });
    await svc.register("a@x.io", "password123");
    expect(updateMany).toHaveBeenCalledWith({ where: { id: "singleton", initializedAt: null }, data: { initializedAt: expect.any(Date) } });
    expect(userCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ isInstanceOwner: true }) });
  });

  it("never names the first team after the person (onboarding asks for the real team name)", async () => {
    const { prisma, teamCreate } = registerPrisma();
    const svc = makeService(prisma, settings({ initializedAt: null }));
    jest.spyOn(svc, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });
    await svc.register("a@x.io", "password123", "Jane Doe");
    expect(teamCreate).toHaveBeenCalledWith({ data: { name: "My Team" } });
  });

  it("later sign-ups keep a personalised team name (they get no onboarding prompt)", async () => {
    const { prisma, teamCreate } = registerPrisma({ firstUser: false });
    const svc = makeService(prisma, settings({ initializedAt: new Date(), allowRegistration: true }));
    jest.spyOn(svc, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });
    await svc.register("b@x.io", "password123", "Jane Doe");
    expect(teamCreate).toHaveBeenCalledWith({ data: { name: "Jane Doe's Team" } });
  });

  it("a subsequent register is 403 when registration is closed and there is no invite", async () => {
    const { prisma } = registerPrisma();
    const svc = makeService(prisma, settings({ initializedAt: new Date(), allowRegistration: false }));
    await expect(svc.register("b@x.io", "password123")).rejects.toThrow(/registration is disabled/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("registration is allowed when allowRegistration is open (created as a non-owner)", async () => {
    const { prisma, userCreate, updateMany } = registerPrisma();
    updateMany.mockResolvedValue({ count: 0 }); // already initialized → not the first user
    const svc = makeService(prisma, settings({ initializedAt: new Date(), allowRegistration: true }));
    jest.spyOn(svc, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });
    await svc.register("c@x.io", "password123");
    expect(userCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ isInstanceOwner: false }) });
  });

  it("an invited email bypasses the closed gate — case-insensitively (invites are stored lowercased)", async () => {
    const { prisma, userCreate, invFind } = registerPrisma();
    invFind.mockResolvedValue({ id: "inv1", email: "mixed@x.io" }); // a pending, non-expired invitation
    const svc = makeService(prisma, settings({ initializedAt: new Date(), allowRegistration: false }));
    jest.spyOn(svc, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });
    // The invitee signs up with their natural (mixed-case) address; the lookup must normalize to match.
    await svc.register("Mixed@X.io", "password123");
    expect(invFind).toHaveBeenCalledWith({ where: { email: "mixed@x.io", expiresAt: { gt: expect.any(Date) } } });
    expect(userCreate).toHaveBeenCalled();
  });
});

describe("AuthService — turnkey local-server auto-provision (LOCAL_AGENT_ENROLL_TOKEN)", () => {
  function prismaWithServer() {
    const userCreate = jest.fn().mockResolvedValue({ id: "u1", email: "a@x.io", name: null, emailVerified: false, twoFaEnabled: false, uiMode: "fleet" });
    const serverCreate = jest.fn().mockResolvedValue({ id: "srv1" });
    const updateMany = jest.fn().mockResolvedValue({ count: 1 }); // first user by default
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(null), create: userCreate },
      teamInvitation: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) =>
        cb({
          user: { create: userCreate },
          team: { create: jest.fn().mockResolvedValue({ id: "t1" }) },
          membership: { create: jest.fn().mockResolvedValue({}) },
          instanceSettings: { updateMany },
          server: { create: serverCreate },
        }),
      ),
    } as unknown as PrismaService;
    return { prisma, serverCreate, updateMany };
  }
  function svc(token: string | undefined, prisma: PrismaService, settings: Record<string, unknown> = { initializedAt: null, allowRegistration: false }, defaultUiMode?: string, pinIp?: string): AuthService {
    const cfg = {
      get: (k: string) =>
        k === "LOCAL_AGENT_ENROLL_TOKEN" ? token : k === "LOCAL_SERVER_PUBLIC_IP" ? pinIp : k === "DEFAULT_UI_MODE" ? defaultUiMode : k === "JWT_ACCESS_SECRET" ? "access-secret-aaaaaaaaaaaa" : k === "JWT_REFRESH_SECRET" ? "refresh-secret-bbbbbbbbbbbb" : undefined,
    } as unknown as ConfigService;
    const instanceSettings = { get: jest.fn().mockResolvedValue(settings), update: jest.fn() } as unknown as InstanceSettingsService;
    const s = new AuthService(
      noCaseVariants(prisma), new JwtService({}), cfg, {} as CryptoService, {} as TotpService,
      { log: jest.fn() } as unknown as AuditService, new FakeRedis() as unknown as RedisService,
      mail, instanceSettings,
    );
    jest.spyOn(s, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });
    return s;
  }

  it("provisions a PENDING 'This machine' server for the first owner when the token is set", async () => {
    const { prisma, serverCreate } = prismaWithServer();
    await svc("local-enroll-token-xyz", prisma).register("a@x.io", "password123");
    expect(serverCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ name: "This machine", teamId: "t1", enrollToken: "local-enroll-token-xyz", isLocal: true, status: "PENDING" }),
    });
  });

  it("turns disk cleanup on by default for 'This machine' (daily cron, 80% threshold)", async () => {
    const { prisma, serverCreate } = prismaWithServer();
    await svc("local-enroll-token-xyz", prisma).register("a@x.io", "password123");
    expect(serverCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ cleanupEnabled: true, cleanupCron: "0 3 * * *", cleanupThresholdPct: 80 }),
    });
  });

  it("pins the server's publicIp from the owner's request host (observed) when no env pin is set", async () => {
    const { prisma, serverCreate } = prismaWithServer();
    await svc("local-enroll-token-xyz", prisma).register("a@x.io", "password123", undefined, undefined, "http://203.0.113.9:3001");
    expect(serverCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ publicIp: "203.0.113.9", ipSource: "observed" }) });
  });

  it("prefers the LOCAL_SERVER_PUBLIC_IP env pin (manual) over the request host", async () => {
    const { prisma, serverCreate } = prismaWithServer();
    await svc("local-enroll-token-xyz", prisma, undefined, undefined, "198.51.100.2").register("a@x.io", "password123", undefined, undefined, "http://203.0.113.9:3001");
    expect(serverCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ publicIp: "198.51.100.2", ipSource: "manual" }) });
  });

  it("does NOT pin an IP when the owner reached the panel via a DNS name", async () => {
    const { prisma, serverCreate } = prismaWithServer();
    await svc("local-enroll-token-xyz", prisma).register("a@x.io", "password123", undefined, undefined, "https://panel.example.com");
    const data = (serverCreate.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data.publicIp).toBeUndefined();
    expect(data.publicIpv6).toBeUndefined();
  });

  it("ignores a private/loopback request host (e.g. an SSH tunnel to the panel)", async () => {
    const { prisma, serverCreate } = prismaWithServer();
    await svc("local-enroll-token-xyz", prisma).register("a@x.io", "password123", undefined, undefined, "http://127.0.0.1:3001");
    expect((serverCreate.mock.calls[0][0] as { data: Record<string, unknown> }).data.publicIp).toBeUndefined();
  });

  it("does NOT provision a local server when the token is unset (manual/remote install unchanged)", async () => {
    const { prisma, serverCreate } = prismaWithServer();
    await svc(undefined, prisma).register("a@x.io", "password123");
    expect(serverCreate).not.toHaveBeenCalled();
  });

  it("does NOT provision for a non-first user even with the token set", async () => {
    const { prisma, serverCreate, updateMany } = prismaWithServer();
    updateMany.mockResolvedValue({ count: 0 }); // already initialized → not the first user
    // registration open so a later user proceeds past the gate
    const s = svc("local-enroll-token-xyz", prisma, { initializedAt: new Date(), allowRegistration: true });
    await s.register("later@x.io", "password123");
    expect(serverCreate).not.toHaveBeenCalled();
  });

  it("creates the user in the uiMode given by DEFAULT_UI_MODE (home for a turnkey install), else fleet", async () => {
    const home = prismaWithServer();
    await svc(undefined, home.prisma, { initializedAt: null, allowRegistration: false }, "home").register("a@x.io", "password123");
    expect(home.serverCreate).not.toHaveBeenCalled(); // token unset → no local server
    expect((home.prisma.user.create as jest.Mock)).toHaveBeenCalledWith({ data: expect.objectContaining({ uiMode: "home" }) });

    const fleet = prismaWithServer();
    await svc(undefined, fleet.prisma, { initializedAt: null, allowRegistration: false }).register("b@x.io", "password123");
    expect((fleet.prisma.user.create as jest.Mock)).toHaveBeenCalledWith({ data: expect.objectContaining({ uiMode: "fleet" }) });
  });
});

describe("AuthService — first-run setup code (SETUP_CODE)", () => {
  function prismaFresh() {
    const userCreate = jest.fn().mockResolvedValue({ id: "u1", email: "a@x.io", name: null, emailVerified: false, twoFaEnabled: false, uiMode: "fleet" });
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(null), create: userCreate },
      teamInvitation: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) =>
        cb({
          user: { create: userCreate },
          team: { create: jest.fn().mockResolvedValue({ id: "t1" }) },
          membership: { create: jest.fn().mockResolvedValue({}) },
          instanceSettings: { updateMany },
        }),
      ),
    } as unknown as PrismaService;
    return { prisma, userCreate, updateMany };
  }
  function svcWith(code: string | undefined, initializedAt: Date | null, allowRegistration: boolean, prisma: PrismaService, notAfter?: string): AuthService {
    const cfg = {
      get: (k: string) =>
        k === "SETUP_CODE" ? code : k === "SETUP_CODE_NOT_AFTER" ? notAfter : k === "JWT_ACCESS_SECRET" ? "access-secret-aaaaaaaaaaaa" : k === "JWT_REFRESH_SECRET" ? "refresh-secret-bbbbbbbbbbbb" : undefined,
    } as unknown as ConfigService;
    const instanceSettings = { get: jest.fn().mockResolvedValue({ initializedAt, allowRegistration }), update: jest.fn() } as unknown as InstanceSettingsService;
    const svc = new AuthService(
      noCaseVariants(prisma),
      new JwtService({}),
      cfg,
      {} as CryptoService,
      {} as TotpService,
      { log: jest.fn() } as unknown as AuditService,
      new FakeRedis() as unknown as RedisService,
      mail,
      instanceSettings,
    );
    jest.spyOn(svc, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });
    return svc;
  }

  it("rejects the first register with a missing or wrong code and writes NOTHING", async () => {
    const { prisma } = prismaFresh();
    const svc = svcWith("abcd1234", null, false, prisma);
    await expect(svc.register("a@x.io", "password123")).rejects.toThrow(/setup code/i);
    await expect(svc.register("a@x.io", "password123", undefined, "wrong")).rejects.toThrow(/setup code/i);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("stores the first registrant's browser zone as the hub default, only while none is set", async () => {
    const { prisma, updateMany } = prismaFresh();
    const svc = svcWith(undefined, null, false, prisma);
    await svc.register("a@x.io", "password123", undefined, undefined, undefined, "Europe/Istanbul");
    expect(updateMany).toHaveBeenCalledWith({ where: { id: "singleton", defaultTimezone: null }, data: { defaultTimezone: "Europe/Istanbul" } });
  });

  it("ignores the zone for a later registrant (the hub default is the first owner's)", async () => {
    const { prisma, updateMany } = prismaFresh();
    updateMany.mockResolvedValue({ count: 0 });
    const svc = svcWith(undefined, new Date(), true, prisma);
    await svc.register("b@x.io", "password123", undefined, undefined, undefined, "Asia/Tokyo");
    expect(updateMany).toHaveBeenCalledTimes(1); // only the initializedAt claim, never a defaultTimezone write
  });

  it("allows the first register with the correct code (becomes owner)", async () => {
    const { prisma, userCreate } = prismaFresh();
    const svc = svcWith("abcd1234", null, false, prisma);
    await svc.register("a@x.io", "password123", undefined, "abcd1234");
    expect(userCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ isInstanceOwner: true }) });
  });

  it("SETUP_CODE_NOT_AFTER: a code past its time is refused, even when it matches, and nothing is written", async () => {
    const { prisma } = prismaFresh();
    const svc = svcWith("abcd1234", null, false, prisma, new Date(Date.now() - 60_000).toISOString());
    await expect(svc.register("a@x.io", "password123", undefined, "abcd1234")).rejects.toThrow(/setup code has expired/i);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("SETUP_CODE_NOT_AFTER: a code still within its time claims the owner as before", async () => {
    const { prisma, userCreate } = prismaFresh();
    const svc = svcWith("abcd1234", null, false, prisma, new Date(Date.now() + 3_600_000).toISOString());
    await svc.register("a@x.io", "password123", undefined, "abcd1234");
    expect(userCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ isInstanceOwner: true }) });
  });

  it("SETUP_CODE_NOT_AFTER is irrelevant once the owner is claimed, and an unreadable time fails closed", async () => {
    const later = prismaFresh();
    later.updateMany.mockResolvedValue({ count: 0 });
    await svcWith("abcd1234", new Date(), true, later.prisma, new Date(Date.now() - 60_000).toISOString()).register("later@x.io", "password123");
    expect(later.userCreate).toHaveBeenCalled();
    const bad = prismaFresh();
    await expect(svcWith("abcd1234", null, false, bad.prisma, "not-a-time").register("a@x.io", "password123", undefined, "abcd1234")).rejects.toThrow(/setup code has expired/i);
  });

  it("is a no-op when no SETUP_CODE is configured (default/dev behavior unchanged)", async () => {
    const { prisma, userCreate } = prismaFresh();
    const svc = svcWith(undefined, null, false, prisma);
    await svc.register("a@x.io", "password123"); // no code needed
    expect(userCreate).toHaveBeenCalled();
  });

  it("is a no-op once the instance is initialized (code is only for the first claim)", async () => {
    const { prisma, userCreate, updateMany } = prismaFresh();
    updateMany.mockResolvedValue({ count: 0 }); // already initialized → not the first user
    const svc = svcWith("abcd1234", new Date(), true, prisma); // registration open
    await svc.register("later@x.io", "password123"); // no code supplied, still succeeds
    expect(userCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ isInstanceOwner: false }) });
  });

  it("refuses an OAuth first sign-in during bootstrap (can't carry a code) — owner must claim via the form first", async () => {
    const { prisma } = prismaFresh();
    const svc = svcWith("abcd1234", null, false, prisma);
    await expect(svc.loginWithGithub("gh@x.io", "GH")).rejects.toThrow(/setup/i);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("AuthService.loginWithGithub", () => {
  it("creates a user + team + membership on first GitHub sign-in (and owns the instance)", async () => {
    const userCreate = jest.fn().mockResolvedValue({ id: "u1", email: "gh@x.io", name: "GH" });
    const teamCreate = jest.fn().mockResolvedValue({ id: "t1" });
    const memberCreate = jest.fn().mockResolvedValue({});
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) =>
        cb({ user: { create: userCreate }, team: { create: teamCreate }, membership: { create: memberCreate }, instanceSettings: { updateMany } }),
      ),
    } as unknown as PrismaService;
    const svc = makeService(prisma);
    const issue = jest.spyOn(svc, "issueTokens");

    const pair = await svc.loginWithGithub("gh@x.io", "GH");

    expect(userCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ email: "gh@x.io", name: "GH", isInstanceOwner: true }) });
    expect(memberCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ role: "OWNER" }) });
    // A new team starts with no project: the first resource (or the user) creates one.
    expect(issue).toHaveBeenCalledWith("u1");
    expect(pair.accessToken).toBeTruthy();
  });

  it("logs an existing (already-verified) user in without creating or updating anything", async () => {
    const tx = jest.fn();
    const update = jest.fn();
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u9", email: "gh@x.io", emailVerified: true }), update },
      $transaction: tx,
    } as unknown as PrismaService;
    const svc = makeService(prisma);
    const issue = jest.spyOn(svc, "issueTokens");

    await svc.loginWithGithub("gh@x.io");

    expect(tx).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(issue).toHaveBeenCalledWith("u9");
  });

  it("heals a pre-existing unverified account by marking it verified (GitHub proved ownership)", async () => {
    const update = jest.fn().mockResolvedValue({ id: "u9", email: "gh@x.io", emailVerified: true });
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u9", email: "gh@x.io", emailVerified: false }), update },
      $transaction: jest.fn(),
    } as unknown as PrismaService;
    const svc = makeService(prisma);
    jest.spyOn(svc, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });

    await svc.loginWithGithub("gh@x.io");

    expect(update).toHaveBeenCalledWith({
      where: { id: "u9" },
      data: expect.objectContaining({ emailVerified: true }),
    });
  });

  it("gates a NEW GitHub user when registration is closed and there is no invite (403, no create)", async () => {
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(null) },
      teamInvitation: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(),
    } as unknown as PrismaService;
    const instanceSettings = {
      get: jest.fn().mockResolvedValue({ initializedAt: new Date(), allowRegistration: false }),
      update: jest.fn(),
    };
    const svc = makeService(prisma, instanceSettings);
    await expect(svc.loginWithGithub("new@x.io")).rejects.toThrow(/registration is disabled/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("AuthService.loginWithOidc", () => {
  function newUserPrisma() {
    const userCreate = jest.fn().mockResolvedValue({ id: "u1", email: "jane@corp.io", name: "Jane" });
    const teamCreate = jest.fn().mockResolvedValue({ id: "t1" });
    const memberCreate = jest.fn().mockResolvedValue({});
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) =>
        cb({ user: { create: userCreate }, team: { create: teamCreate }, membership: { create: memberCreate }, instanceSettings: { updateMany } }),
      ),
    } as unknown as PrismaService;
    return { prisma, userCreate, teamCreate, memberCreate, updateMany };
  }

  it("provisions a new user (verified, owner, team + defaults) when the email domain is allowed", async () => {
    const { prisma, userCreate, memberCreate } = newUserPrisma();
    const svc = makeService(prisma);
    const issue = jest.spyOn(svc, "issueTokens");
    await svc.loginWithOidc("jane@corp.io", "Jane", ["corp.io"]);
    expect(userCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ email: "jane@corp.io", name: "Jane", emailVerified: true, isInstanceOwner: true }) });
    expect(memberCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ role: "OWNER" }) });
    expect(issue).toHaveBeenCalledWith("u1");
  });

  it("rejects a NEW user whose email domain is not on the allowlist (403, no provisioning)", async () => {
    const { prisma } = newUserPrisma();
    const svc = makeService(prisma);
    await expect(svc.loginWithOidc("evil@attacker.io", undefined, ["corp.io"])).rejects.toThrow(/domain/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("provisions a new user with an EMPTY allowlist even when allowRegistration is closed (SSO bypasses that gate)", async () => {
    const { prisma, userCreate } = newUserPrisma();
    // Initialized + closed registration: password register would be blocked, but SSO provisioning is not.
    const instanceSettings = { get: jest.fn().mockResolvedValue({ initializedAt: new Date(), allowRegistration: false }), update: jest.fn() };
    const svc = makeService(prisma, instanceSettings);
    jest.spyOn(svc, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });
    await svc.loginWithOidc("late@corp.io", undefined, []);
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(userCreate).toHaveBeenCalled();
  });

  it("logs an existing verified user in without provisioning", async () => {
    const update = jest.fn();
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u9", email: "jane@corp.io", emailVerified: true }), update },
      $transaction: jest.fn(),
    } as unknown as PrismaService;
    const svc = makeService(prisma);
    const issue = jest.spyOn(svc, "issueTokens");
    await svc.loginWithOidc("jane@corp.io", undefined, ["corp.io"]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(issue).toHaveBeenCalledWith("u9");
  });

  it("heals a pre-existing unverified account (the IdP proved email ownership)", async () => {
    const update = jest.fn().mockResolvedValue({ id: "u9", email: "jane@corp.io", emailVerified: true });
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u9", email: "jane@corp.io", emailVerified: false }), update },
      $transaction: jest.fn(),
    } as unknown as PrismaService;
    const svc = makeService(prisma);
    jest.spyOn(svc, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });
    await svc.loginWithOidc("jane@corp.io", undefined, []);
    expect(update).toHaveBeenCalledWith({ where: { id: "u9" }, data: expect.objectContaining({ emailVerified: true }) });
  });
});

describe("AuthService provider sign-in and the letter case of the email", () => {
  function prismaWith(emails: string[]) {
    const users = emails.map((email, i) => ({ id: `u${i}`, email, emailVerified: true }));
    return {
      user: { findUnique: jest.fn(async ({ where }: { where: { email: string } }) => users.find((u) => u.email === where.email) ?? null), findMany: jest.fn().mockResolvedValue(users) },
      $transaction: jest.fn().mockRejectedValue(new Error("would create an account")),
    } as unknown as PrismaService;
  }
  const via = {
    github: (svc: ReturnType<typeof makeService>, email: string) => svc.loginWithGithub(email),
    oidc: (svc: ReturnType<typeof makeService>, email: string) => svc.loginWithOidc(email, undefined, []),
  };

  it.each(["github", "oidc"] as const)("%s: opens the account that differs only in letter case, preferring an exact match", async (p) => {
    const svc = makeService(prismaWith(["jane@corp.io"]));
    const issue = jest.spyOn(svc, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });
    await via[p](svc, "Jane@Corp.io");
    expect(issue).toHaveBeenCalledWith("u0");
    const both = makeService(prismaWith(["jane@corp.io", "Jane@corp.io"]));
    const issueBoth = jest.spyOn(both, "issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "b" });
    await via[p](both, "Jane@corp.io");
    expect(issueBoth).toHaveBeenCalledWith("u1");
  });

  // The database prefilter is an ILIKE, so it also returns these; none of them is the same address. An existing account is
  // signed in whatever its domain, a new one is refused by the allowlist (before the costly password hash).
  it.each(["johnXdoe@corp.io", "john-doe@corp.io", "john_doe@corp.io.evil.io"])("never opens %s for john_doe@corp.io", async (other) => {
    const svc = makeService(prismaWith([other]));
    const issue = jest.spyOn(svc, "issueTokens");
    await expect(svc.loginWithOidc("john_doe@corp.io", undefined, ["other.io"])).rejects.toThrow(/domain is not permitted/);
    expect(issue).not.toHaveBeenCalled();
  });

  it("does not fold a look-alike letter into ASCII (Kelvin sign)", async () => {
    const svc = makeService(prismaWith(["mike@corp.io"]));
    await expect(svc.loginWithOidc("mi\u212Ae@corp.io", undefined, ["other.io"])).rejects.toThrow(/domain is not permitted/);
  });

  // Otherwise anyone who can register could claim "Jane@corp.io" and catch jane@corp.io's provider sign-ins.
  it("refuses to register, or change to, another account's address in a different letter case", async () => {
    const svc = makeService(prismaWith(["jane@corp.io"]));
    await expect(svc.register("Jane@Corp.io", "password123")).rejects.toThrow("email already registered");
    const password = await fixtureHash("pw");
    const prisma = prismaWith(["jane@corp.io"]);
    (prisma.user.findUnique as jest.Mock).mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? { id: "me", email: "me@corp.io", password } : null));
    await expect(makeService(prisma).updateProfile("me", { email: "Jane@Corp.io", currentPassword: "pw" })).rejects.toThrow("email already in use");
  });

  it("refuses to guess between several accounts", async () => {
    const svc = makeService(prismaWith(["jane@corp.io", "JANE@corp.io"]));
    await expect(svc.loginWithOidc("Jane@corp.io", undefined, [])).rejects.toThrow(/letter case/);
  });
});

describe("AuthService password reset", () => {
  it("forgot: creates a hashed single-use token and emails the reset link (existing user)", async () => {
    const create = jest.fn().mockResolvedValue({});
    const invalidate = jest.fn().mockResolvedValue({ count: 0 });
    const findUnique = jest.fn().mockResolvedValue({ id: "u1", email: "Mixed@Case.com", name: "A" });
    const prisma = {
      user: { findUnique },
      verificationToken: { updateMany: invalidate, create },
    } as unknown as PrismaService;
    (mail.send as jest.Mock).mockClear();
    (mail.send as jest.Mock).mockResolvedValue(true);
    await makeService(prisma).requestPasswordReset("Mixed@Case.com");
    // Looks up by the RAW email (matches register/login, which are case-sensitive) — NOT lowercased,
    // so a mixed-case account isn't silently skipped.
    expect(findUnique).toHaveBeenCalledWith({ where: { email: "Mixed@Case.com" } });
    // prior reset tokens are burned first
    expect(invalidate).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ userId: "u1", purpose: "PASSWORD_RESET", usedAt: null }) }),
    );
    // what's STORED is a sha256 hash, never the raw token
    const data = create.mock.calls[0][0].data;
    expect(data.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(data.purpose).toBe("PASSWORD_RESET");
    // the emailed link carries a raw token (distinct from the stored hash)
    const [, email] = (mail.send as jest.Mock).mock.calls[0];
    expect(email.html).toContain("/reset-password?token=");
    expect(email.html).not.toContain(data.tokenHash);
  });

  it("forgot: silent + still resolves for an unknown email (no enumeration)", async () => {
    const create = jest.fn();
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(null) }, verificationToken: { create } } as unknown as PrismaService;
    await expect(makeService(prisma).requestPasswordReset("ghost@x.io")).resolves.toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });

  it("forgot: fail-soft — a mailer failure still resolves (link goes to the server console log)", async () => {
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: "u1", email: "a@b.c", name: null }) },
      verificationToken: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), create: jest.fn().mockResolvedValue({}) },
    } as unknown as PrismaService;
    (mail.send as jest.Mock).mockClear();
    (mail.send as jest.Mock).mockResolvedValue(false);
    await expect(makeService(prisma).requestPasswordReset("a@b.c")).resolves.toBeUndefined();
    (mail.send as jest.Mock).mockResolvedValue(true); // restore for other tests
  });

  it("reset: valid token updates the password, consumes the token, and revokes all sessions and passkeys", async () => {
    const passkeys = jest.fn().mockResolvedValue({ count: 1 });
    const userUpdate = jest.fn().mockResolvedValue({});
    const consume = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      verificationToken: {
        findUnique: jest.fn().mockResolvedValue({ id: "vt1", userId: "u1", purpose: "PASSWORD_RESET", usedAt: null, expiresAt: new Date(Date.now() + 10000) }),
        updateMany: consume,
      },
      user: { update: userUpdate },
      passkey: { deleteMany: passkeys },
    } as unknown as PrismaService;
    const svc = makeService(prisma);
    const revoke = jest.spyOn(svc, "logoutAll");
    await svc.resetPassword("raw-token", "new-pass-1234");
    expect(consume).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "vt1", usedAt: null } }));
    const data = userUpdate.mock.calls[0][0].data;
    expect(data.password).toBeTruthy();
    expect(data.password).not.toBe("new-pass-1234"); // stored hashed
    expect(revoke).toHaveBeenCalledWith("u1");
    expect(passkeys).toHaveBeenCalledWith({ where: { userId: "u1" } });
  });

  it("reset: rejects an unknown or expired token", async () => {
    const unknown = { verificationToken: { findUnique: jest.fn().mockResolvedValue(null) } } as unknown as PrismaService;
    await expect(makeService(unknown).resetPassword("bogus", "new-pass-1234")).rejects.toThrow(/invalid or expired/);
    const expired = {
      verificationToken: { findUnique: jest.fn().mockResolvedValue({ id: "vt", userId: "u1", purpose: "PASSWORD_RESET", usedAt: null, expiresAt: new Date(Date.now() - 1000) }) },
    } as unknown as PrismaService;
    await expect(makeService(expired).resetPassword("x", "new-pass-1234")).rejects.toThrow(/invalid or expired/);
  });

  it("forgot: per-email rate limit trips a 429 after too many requests", async () => {
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(null) } } as unknown as PrismaService;
    const svc = makeService(prisma); // one FakeRedis (counter) for the whole test
    for (let i = 0; i < 5; i++) await svc.requestPasswordReset("spam@x.io");
    await expect(svc.requestPasswordReset("spam@x.io")).rejects.toThrow(/too many/);
  });
});

describe("AuthService TOTP replay protection (real TotpService + otplib, stateful user row)", () => {
  const secret = new TotpService().generateSecret();
  const totpSvc = new TotpService();

  async function build() {
    const passwordHash = await fixtureHash("pw");
    const row: { id: string; email: string; password: string; twoFaEnabled: boolean; twoFaSecret: string; twoFaLastStep: number | null } = {
      id: "u1", email: "a@b.c", password: passwordHash, twoFaEnabled: true, twoFaSecret: "enc", twoFaLastStep: null,
    };
    // the conditional claim of AuthService.verifyTwoFactorCode, evaluated like the database would
    const updateMany = jest.fn(async ({ where, data }: { where: { OR: ({ twoFaLastStep: null } | { twoFaLastStep: { lt: number } })[] }; data: { twoFaLastStep: number } }) => {
      const ok = where.OR.some((c) => (c.twoFaLastStep === null ? row.twoFaLastStep === null : row.twoFaLastStep !== null && row.twoFaLastStep < (c.twoFaLastStep as { lt: number }).lt));
      if (ok) row.twoFaLastStep = data.twoFaLastStep;
      return { count: ok ? 1 : 0 };
    });
    const prisma = {
      user: { findUnique: jest.fn(async () => ({ ...row })), updateMany },
      twoFactorRecoveryCode: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), count: jest.fn() },
    } as unknown as PrismaService;
    const svc = new AuthService(
      prisma,
      new JwtService({}),
      config,
      { decrypt: () => secret, encrypt: (s: string) => s, hmac: (d: string) => createHash("sha256").update(d).digest("hex"), hmacCandidates: (d: string) => [createHash("sha256").update(d).digest("hex")] } as unknown as CryptoService,
      totpSvc,
      { log: jest.fn() } as unknown as AuditService,
      new FakeRedis() as unknown as RedisService,
      mail,
      { get: jest.fn(), update: jest.fn() } as unknown as InstanceSettingsService,
    );
    return { svc, row };
  }

  afterEach(() => jest.useRealTimers());

  it("the same code cannot log in twice", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "queueMicrotask"], now: 1_800_000_000_000 });
    const { svc } = await build();
    const code = authenticator.generate(secret);
    expect((await svc.login("a@b.c", "pw", code) as { tokens: unknown }).tokens).toBeTruthy();
    await expect(svc.login("a@b.c", "pw", code)).rejects.toThrow(/2FA/);
  });

  it("the code of the NEXT time-step is accepted after one was used", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "queueMicrotask"], now: 1_800_000_000_000 });
    const { svc, row } = await build();
    const first = authenticator.generate(secret);
    await svc.login("a@b.c", "pw", first);
    const stepAfterFirst = row.twoFaLastStep!;
    jest.setSystemTime(1_800_000_000_000 + 31_000); // the next 30 s step
    const next = authenticator.generate(secret);
    expect(next).not.toBe(first);
    expect((await svc.login("a@b.c", "pw", next) as { tokens: unknown }).tokens).toBeTruthy();
    expect(row.twoFaLastStep).toBeGreaterThan(stepAfterFirst);
  });

  it("an OLDER step still inside the +-1 window is refused once a newer one was used", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "queueMicrotask"], now: 1_800_000_000_000 });
    const { svc } = await build();
    const older = authenticator.generate(secret); // step N
    jest.setSystemTime(1_800_000_000_000 + 31_000);
    await svc.login("a@b.c", "pw", authenticator.generate(secret)); // step N+1 used
    await expect(svc.login("a@b.c", "pw", older)).rejects.toThrow(/2FA/); // N is in window but <= last step
  });

  it("two concurrent logins with the same code: exactly one wins", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "queueMicrotask"], now: 1_800_000_000_000 });
    const { svc } = await build();
    const code = authenticator.generate(secret);
    const r = await Promise.allSettled([svc.login("a@b.c", "pw", code), svc.login("a@b.c", "pw", code)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });

  it("a Unicode-digit spelling of a valid code is refused", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "queueMicrotask"], now: 1_800_000_000_000 });
    const { svc, row } = await build();
    const code = authenticator.generate(secret);
    const fullWidth = [...code].map((d) => String.fromCharCode(0xff10 + Number(d))).join("");
    const arabicIndic = [...code].map((d) => String.fromCharCode(0x0660 + Number(d))).join("");
    for (const bad of [fullWidth, arabicIndic]) await expect(svc.login("a@b.c", "pw", bad)).rejects.toThrow(/2FA/);
    expect(row.twoFaLastStep).toBeNull(); // nothing was consumed
    expect((await svc.login("a@b.c", "pw", code) as { tokens: unknown }).tokens).toBeTruthy(); // the real one still works
  });
});

describe("AuthService 2FA enrollment transitions", () => {
  const codeFor = (secret: string, now: number) => authenticator.clone({ epoch: now }).generate(secret);
  const T0 = 1_800_000_000_000;

  function build(rows: { user: Record<string, unknown>; claimCount?: number }) {
    const state = { ...rows.user };
    const userUpdateMany = jest.fn(async () => ({ count: rows.claimCount ?? 1 }));
    const createMany = jest.fn().mockResolvedValue({ count: 10 });
    const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    const prisma = {
      user: { findUnique: jest.fn(async () => ({ ...state })), updateMany: userUpdateMany },
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb({ user: { updateMany: userUpdateMany }, twoFactorRecoveryCode: { deleteMany, createMany } })),
    } as unknown as PrismaService;
    const secret = new TotpService().generateSecret();
    const svc = new AuthService(
      prisma,
      new JwtService({}),
      config,
      { decrypt: () => secret, encrypt: (s: string) => s, hmac: (d: string) => createHash("sha256").update(d).digest("hex"), hmacCandidates: (d: string) => [createHash("sha256").update(d).digest("hex")] } as unknown as CryptoService,
      new TotpService(),
      { log: jest.fn() } as unknown as AuditService,
      new FakeRedis() as unknown as RedisService,
      mail,
      { get: jest.fn(), update: jest.fn() } as unknown as InstanceSettingsService,
    );
    return { svc, secret, userUpdateMany, createMany, deleteMany };
  }
  afterEach(() => jest.useRealTimers());

  it("enable2FA on an account that already has 2FA is refused: no recovery codes, no counter write", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "queueMicrotask"], now: T0 });
    const b = build({ user: { id: "u1", twoFaSecret: "enc", twoFaEnabled: true, twoFaEnrollVersion: 1, twoFaLastStep: 99 } });
    await expect(b.svc.enable2FA("u1", codeFor(b.secret, T0))).rejects.toThrow(/already enabled/);
    expect(b.userUpdateMany).not.toHaveBeenCalled();
    expect(b.createMany).not.toHaveBeenCalled();
  });

  it("enable2FA fails (and issues nothing) when the pending enrollment changed under it", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "queueMicrotask"], now: T0 });
    const b = build({ user: { id: "u1", twoFaSecret: "enc", twoFaEnabled: false, twoFaEnrollVersion: 1, twoFaLastStep: null }, claimCount: 0 });
    await expect(b.svc.enable2FA("u1", codeFor(b.secret, T0))).rejects.toThrow(/enrollment changed/);
    expect(b.createMany).not.toHaveBeenCalled(); // the transaction threw before the codes were written
  });

  it("the login claim pins enabled state, secret and enrollment version", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "queueMicrotask"], now: T0 });
    const passwordHash = await fixtureHash("pw");
    const b = build({ user: { id: "u1", email: "a@b.c", password: passwordHash, twoFaSecret: "enc", twoFaEnabled: true, twoFaEnrollVersion: 7, twoFaLastStep: null } });
    await b.svc.login("a@b.c", "pw", codeFor(b.secret, T0));
    expect(b.userUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "u1", twoFaEnabled: true, twoFaSecret: "enc", twoFaEnrollVersion: 7 }) }),
    );
  });
});
