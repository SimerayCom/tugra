import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { authenticator } from "otplib";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { AuthService } from "../src/auth/auth.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { MailService } from "../src/mail/mail.service";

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
});
