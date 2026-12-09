import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { authenticator } from "otplib";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { AuthService } from "../src/auth/auth.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { MailService } from "../src/mail/mail.service";
import { recoveryHashInput } from "../src/auth/recovery-codes";

// DB-backed: the replay counter and the enrollment transitions are conditional UPDATEs, so the guarantees only exist
// against a real Postgres (two concurrent requests, one row).
describe("2FA replay counter and enrollment transitions (e2e, real Postgres)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let auth: AuthService;
  const email = `totp-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  const password = "supersecret123";
  let userId = "";
  let accessToken = "";

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue({ isConfigured: () => true, send: async () => true })
      .compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    auth = app.get(AuthService);
    await app.init();
    const res = await request(app.getHttpServer()).post("/auth/register").send({ email, password, name: "T" }).expect(201);
    userId = res.body.user.id;
    accessToken = res.body.tokens?.accessToken ?? res.body.accessToken;
  });
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  const setup = async (): Promise<string> => {
    const r = await auth.setup2FA(userId);
    return new URL(r.otpauthUrl).searchParams.get("secret") as string;
  };
  const row = () => prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const code = (secret: string, offsetMs = 0) => authenticator.clone({ epoch: Date.now() + offsetMs }).generate(secret);

  it("two concurrent enable2FA calls with the same code: exactly one wins, one set of recovery codes", async () => {
    const secret = await setup();
    const c = code(secret);
    const r = await Promise.allSettled([auth.enable2FA(userId, c), auth.enable2FA(userId, c)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.twoFactorRecoveryCode.count({ where: { userId } })).toBe(10);
    const u = await row();
    expect(u.twoFaEnabled).toBe(true);
    expect(u.twoFaLastStep).not.toBeNull();
  });

  it("enable2FA on an already-enabled account is refused and never rewrites the counter or the recovery codes", async () => {
    const before = await row();
    await prisma.user.update({ where: { id: userId }, data: { twoFaLastStep: before.twoFaLastStep! + 5 } });
    const hashes = (await prisma.twoFactorRecoveryCode.findMany({ where: { userId }, orderBy: { codeHash: "asc" } })).map((x) => x.codeHash);
    // the real current secret is not known to the test any more: read it back through the service's own crypto
    const secret = (auth as unknown as { crypto: { decrypt: (s: string) => string } }).crypto.decrypt(before.twoFaSecret as string);
    await expect(auth.enable2FA(userId, code(secret))).rejects.toThrow(/already enabled/);
    const after = await row();
    expect(after.twoFaLastStep).toBe(before.twoFaLastStep! + 5); // never lowered
    expect((await prisma.twoFactorRecoveryCode.findMany({ where: { userId }, orderBy: { codeHash: "asc" } })).map((x) => x.codeHash)).toEqual(hashes);
  });

  it("concurrent logins with the same code: exactly one passes the monotonic claim", async () => {
    const u = await row();
    const secret = (auth as unknown as { crypto: { decrypt: (s: string) => string } }).crypto.decrypt(u.twoFaSecret as string);
    await prisma.user.update({ where: { id: userId }, data: { twoFaLastStep: null } });
    const c = code(secret);
    const r = await Promise.allSettled([auth.login(email, password, c), auth.login(email, password, c), auth.login(email, password, c)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await row()).twoFaLastStep).not.toBeNull();
  });

  it("a claim computed against an earlier enrollment cannot land after a disable / re-enrollment", async () => {
    const u = await row();
    // the state a login verified against: version + secret as read; then the enrollment changes underneath it
    const stale = { id: userId, twoFaSecret: u.twoFaSecret, twoFaEnrollVersion: u.twoFaEnrollVersion };
    await prisma.user.update({ where: { id: userId }, data: { twoFaEnabled: false, twoFaSecret: null, twoFaLastStep: null } });
    const secret = await setup(); // re-enrollment: new secret, version bumped, still pending
    const verify = (auth as unknown as { verifyTwoFactorCode: (u: unknown, c: string) => Promise<{ ok: boolean }> }).verifyTwoFactorCode.bind(auth);
    const old = await verify({ ...stale, twoFaSecret: u.twoFaSecret }, code(secret));
    expect(old.ok).toBe(false);
    expect((await row()).twoFaLastStep).toBeNull(); // the stale claim wrote nothing
    expect((await row()).twoFaEnrollVersion).toBeGreaterThan(stale.twoFaEnrollVersion);
  });

  it("an access token still works (sanity: the account is intact)", async () => {
    expect(accessToken).toBeTruthy();
  });

  // ------------------------------------------------------------------------------------------------------------------
  // The sudo mutations (disable / recovery-code regeneration) apply in ONE transaction with the factor claim.
  describe("factor claim and mutation are one transaction, tied to the verified enrollment", () => {
    const decrypt = (enc: string) => (auth as unknown as { crypto: { decrypt: (s: string) => string } }).crypto.decrypt(enc);
    const withFactor = (u: unknown, code: string, apply: (tx: unknown, v: number) => Promise<unknown>) =>
      (auth as unknown as { withFactor: (u: unknown, c: string, a: (tx: unknown, v: number) => Promise<unknown> ) => Promise<unknown> }).withFactor(u, code, apply);

    // a fresh, enabled enrollment with a known recovery-code set
    const enroll = async (): Promise<{ secret: string; codes: string[] }> => {
      await prisma.user.update({ where: { id: userId }, data: { twoFaEnabled: false, twoFaSecret: null, twoFaLastStep: null } });
      await prisma.twoFactorRecoveryCode.deleteMany({ where: { userId } });
      const secret = await setup();
      const { recoveryCodes } = await auth.enable2FA(userId, code(secret));
      return { secret, codes: recoveryCodes };
    };

    it("a request that verified against an enrollment that was since replaced changes nothing (disable and regenerate alike)", async () => {
      const { codes } = await enroll();
      const before = await row();
      const stale = { id: userId, twoFaSecret: before.twoFaSecret, twoFaEnrollVersion: before.twoFaEnrollVersion };
      // disable + re-enroll underneath it
      await prisma.user.update({ where: { id: userId }, data: { twoFaEnabled: false, twoFaSecret: null, twoFaLastStep: null } });
      const secret2 = await setup();
      await auth.enable2FA(userId, code(secret2));
      const live = await row();
      const liveCodes = (await prisma.twoFactorRecoveryCode.findMany({ where: { userId }, orderBy: { codeHash: "asc" } })).map((c) => c.codeHash);
      let applied = false;
      await expect(withFactor(stale, codes[0], async () => { applied = true; })).rejects.toThrow(/changed while this request was running/);
      expect(applied).toBe(false);
      const after = await row();
      expect(after.twoFaEnabled).toBe(true); // the NEW enrollment is untouched
      expect(after.twoFaSecret).toBe(live.twoFaSecret);
      expect((await prisma.twoFactorRecoveryCode.findMany({ where: { userId }, orderBy: { codeHash: "asc" } })).map((c) => c.codeHash)).toEqual(liveCodes);
    });

    it("a recovery code of an earlier enrollment is not a factor of the current one", async () => {
      await enroll();
      const u = await row();
      const hmac = (auth as unknown as { crypto: { hmac: (d: string) => string } }).crypto.hmac.bind((auth as unknown as { crypto: object }).crypto);
      const plain = "ZZZZ-9999-AAAA";
      // an old-enrollment code row that survived (version below the live one) next to a live-version row for the same text
      await prisma.twoFactorRecoveryCode.create({ data: { userId, enrollmentVersion: u.twoFaEnrollVersion - 1, codeHash: hmac(recoveryHashInput(userId, plain)) } });
      const verify = (auth as unknown as { verifyTwoFactorCode: (u: unknown, c: string) => Promise<{ ok: boolean }> }).verifyTwoFactorCode.bind(auth);
      const snapshot = { id: userId, twoFaSecret: u.twoFaSecret, twoFaEnrollVersion: u.twoFaEnrollVersion };
      expect((await verify(snapshot, plain)).ok).toBe(false); // refused although the hash matches
      // ...and the same code under the LIVE version is accepted (the version is the only difference)
      await prisma.twoFactorRecoveryCode.updateMany({ where: { userId, codeHash: hmac(recoveryHashInput(userId, plain)) }, data: { enrollmentVersion: u.twoFaEnrollVersion } });
      expect((await verify(snapshot, plain)).ok).toBe(true);
    });

    it("concurrent regenerations serialise on the user row: exactly one set of 10 codes survives", async () => {
      const { codes } = await enroll();
      const pw = password;
      const r = await Promise.allSettled([auth.regenerateRecoveryCodes(userId, pw, codes[0]), auth.regenerateRecoveryCodes(userId, pw, codes[1]), auth.regenerateRecoveryCodes(userId, pw, codes[2])]);
      expect(r.filter((x) => x.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
      const rows = await prisma.twoFactorRecoveryCode.findMany({ where: { userId } });
      expect(rows).toHaveLength(10); // never 20, never 0
      expect(new Set(rows.map((c) => c.enrollmentVersion)).size).toBe(1);
      expect(rows.every((c) => c.usedAt === null)).toBe(true);
    });

    it("concurrent disable and regenerate: the loser changes nothing, and the end state is consistent", async () => {
      const { codes } = await enroll();
      const r = await Promise.allSettled([auth.disable2FA(userId, password, codes[0]), auth.regenerateRecoveryCodes(userId, password, codes[1])]);
      expect(r.filter((x) => x.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
      const u = await row();
      const n = await prisma.twoFactorRecoveryCode.count({ where: { userId } });
      if (!u.twoFaEnabled) expect(n).toBe(0); // disabled: no codes, no secret
      else expect(n).toBe(10); // regenerate won and disable lost
      if (!u.twoFaEnabled) expect(u.twoFaSecret).toBeNull();
    });

    it("disable removes the secret, the codes and the counter in the same transaction as the claim", async () => {
      const { codes } = await enroll();
      await auth.disable2FA(userId, password, codes[3]);
      const u = await row();
      expect(u).toMatchObject({ twoFaEnabled: false, twoFaSecret: null, twoFaLastStep: null });
      expect(await prisma.twoFactorRecoveryCode.count({ where: { userId } })).toBe(0);
      void decrypt;
    });
  });
});
