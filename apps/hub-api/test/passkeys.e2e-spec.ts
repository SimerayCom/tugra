import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerStorage } from "@nestjs/throttler";
import { authenticator as totp } from "otplib";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { AuthService } from "../src/auth/auth.service";
import { MailService } from "../src/mail/mail.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { Authenticator, b64u } from "./helpers/authenticator";

// The whole way through HTTP, Postgres and Redis: single-use challenges and the counter claim only exist there.
describe("passkeys (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const send = jest.fn(async (_to: string, _mail: { subject: string; text: string }) => true);
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const password = "supersecret123";
  const HOST = "panel.example.com";
  const ORIGIN = `https://${HOST}`;

  const http = () => request(app.getHttpServer());
  const signUp = async (name: string) => {
    const r = await http().post("/auth/register").send({ email: `pk-${name}-${run}@tugra.test`, password, name }).expect(201);
    return { id: r.body.user.id as string, token: r.body.tokens.accessToken as string, email: r.body.user.email as string };
  };
  type User = Awaited<ReturnType<typeof signUp>>;
  const as = (u: User, r: request.Test) => r.set("Authorization", `Bearer ${u.token}`).set("X-Forwarded-Host", HOST).set("X-Forwarded-Proto", "https");
  const options = (u: User, body: object = { password }) => as(u, http().post("/auth/passkeys/options")).send(body);
  const add = async (u: User, key: Authenticator) => {
    const { body } = await options(u).expect(200);
    return as(u, http().post("/auth/passkeys")).send({ name: "Laptop", ...key.create(body.challenge) });
  };
  const challenge = async () => (await http().post("/auth/passkeys/login/options").set("X-Forwarded-Host", HOST).expect(200)).body.challenge as string;
  /** Sign in as the browser that was given the challenge. */
  const login = (u: User, answer: { clientDataJSON: string }, cookie = JSON.parse(Buffer.from(answer.clientDataJSON, "base64url").toString()).challenge as string) =>
    http().post("/auth/passkeys/login").set("Cookie", `tg_passkey=${cookie}`).send({ userHandle: b64u(u.id), ...answer });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(MailService).useValue({ isConfigured: () => true, send }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.init();
  }, 300_000);
  // The per-address limits are not what is tested here.
  beforeEach(() => {
    (app.get(ThrottlerStorage, { strict: false }) as unknown as { storage: Map<string, unknown> }).storage.clear();
  });
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { contains: run } } }).catch(() => undefined);
    await app.close();
  });

  it("is added with the password, told by email, and signs in without it", async () => {
    const u = await signUp("ann");
    const key = new Authenticator(ORIGIN);
    send.mockClear();
    const made = await add(u, key);
    expect(made.status).toBe(201);
    await as(u, http().patch(`/auth/passkeys/${made.body.id}`)).send({ name: "a\u0000b" }).expect(400);
    expect(made.body).toMatchObject({ name: "Laptop", host: HOST, lastUsedAt: null });
    expect(JSON.stringify(made.body)).not.toMatch(/publicKey|credential/i);
    expect(send).toHaveBeenCalledWith(u.email, expect.objectContaining({ subject: "A passkey was added to your Tugra account" }));
    expect((await http().get("/instance/status").expect(200)).body.authProviders.passkey).toBe(true);

    const signed = key.get(await challenge());
    const r = await login(u, signed).expect(200);
    expect((r.headers["set-cookie"] as unknown as string[]).join()).toMatch(/tg_access=/);
    const me = await http().get("/auth/me").set("Authorization", `Bearer ${r.body.tokens.accessToken}`).expect(200);
    expect(me.body.id).toBe(u.id);
    expect((await as(u, http().get("/auth/passkeys")).expect(200)).body[0].lastUsedAt).not.toBeNull();
    await login(u, signed).expect(401); // the same answer again
    await login(u, key.get(await challenge()), "another-browser").expect(401);
    await login(u, key.get(await challenge())).expect(200);
  });

  it("a sign-in belongs to the browser that asked for it", async () => {
    const u = await signUp("gus");
    const key = new Authenticator(ORIGIN);
    await add(u, key);
    const asked = await http().post("/auth/passkeys/login/options").set("X-Forwarded-Host", HOST).expect(200);
    const cookie = (asked.headers["set-cookie"] as unknown as string[]).find((c) => c.startsWith("tg_passkey="))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    const body = { userHandle: b64u(u.id), ...key.get(asked.body.challenge) };
    await http().post("/auth/passkeys/login").send(body).expect(401); // posted from elsewhere: no cookie
    await http().post("/auth/passkeys/login").set("Cookie", cookie.split(";")[0]).send(body).expect(200);
  });

  it("asks for the password, and for a 2FA code when 2FA is on", async () => {
    const u = await signUp("bea");
    await options(u, { password: "wrong-password" }).expect(401);
    const auth = app.get(AuthService);
    const secret = new URL((await auth.setup2FA(u.id)).otpauthUrl).searchParams.get("secret")!;
    const { recoveryCodes } = await auth.enable2FA(u.id, totp.generate(secret));
    await options(u).expect(401);
    await options(u, { password, code: "000000" }).expect(401);
    await options(u, { password, code: recoveryCodes[0] }).expect(200);
    await options(u, { password, code: recoveryCodes[0] }).expect(401);
  });

  it("refuses a challenge it did not give to this account, one used twice, and a page on another address", async () => {
    const [u, other] = [await signUp("cem"), await signUp("deb")];
    const key = new Authenticator(ORIGIN);
    const post = (who: User, body: object) => as(who, http().post("/auth/passkeys")).send({ name: "x", ...body });
    await post(u, key.create(b64u("never given"))).expect(400);
    const theirs = (await options(other).expect(200)).body.challenge;
    await post(u, key.create(theirs)).expect(400);
    const mine = (await options(u).expect(200)).body.challenge;
    await post(u, key.create(mine, { origin: `https://app.${HOST}` })).expect(400);
    await post(u, key.create(mine)).expect(400); // used up by the refused one
    const again = (await options(u).expect(200)).body.challenge;
    await post(u, key.create(again, { origin: `${ORIGIN}:8443` })).expect(400);
    expect(await prisma.passkey.count({ where: { userId: { in: [u.id, other.id] } } })).toBe(0);
    expect((await add(u, key)).status).toBe(201);
    expect((await add(other, key)).status).toBe(409); // one passkey, one account
    await http().post("/auth/passkeys/login/options").set("X-Forwarded-Host", "203.0.113.7:3001").expect(400);
  });

  it("two requests with one counter value: one of them signs in", async () => {
    const u = await signUp("eva");
    const key = new Authenticator(ORIGIN, "ed25519");
    await add(u, key);
    key.counter = 5;
    const both = await Promise.all([key.get(await challenge()), key.get(await challenge())].map((s) => login(u, s)));
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it("a password reset by email removes them, a password change does not", async () => {
    const u = await signUp("hal");
    const key = new Authenticator(ORIGIN);
    await add(u, key);
    const auth = app.get(AuthService);
    await auth.changePassword(u.id, password, "another-secret-1");
    expect(await prisma.passkey.count({ where: { userId: u.id } })).toBe(1);
    const started = (await options(u, { password: "another-secret-1" }).expect(200)).body.challenge; // somebody is adding one meanwhile
    send.mockClear();
    await auth.requestPasswordReset(u.email);
    const mail = send.mock.calls.find(([, m]) => /reset/i.test(m.subject))![1];
    await auth.resetPassword(/token=([\w-]+)/.exec(mail.text)![1], "another-secret-2");
    await as(u, http().post("/auth/passkeys")).send({ name: "x", ...new Authenticator(ORIGIN).create(started) }).expect((r) => expect([400, 401]).toContain(r.status));
    expect(await prisma.passkey.count({ where: { userId: u.id } })).toBe(0);
    await login(u, key.get(await challenge())).expect(401);
  });

  it("only its owner can rename or remove it, and a removed one no longer signs in", async () => {
    const [u, other] = [await signUp("fay"), await signUp("ida")];
    const key = new Authenticator(ORIGIN);
    const { id } = (await add(u, key)).body;
    await as(other, http().patch(`/auth/passkeys/${id}`)).send({ name: "mine" }).expect(404);
    await as(other, http().delete(`/auth/passkeys/${id}`)).expect(404);
    expect((await as(u, http().patch(`/auth/passkeys/${id}`)).send({ name: "Phone" }).expect(200)).body.name).toBe("Phone");
    await login(other, key.get(await challenge())).expect(401);
    await as(u, http().delete(`/auth/passkeys/${id}`)).expect(200);
    await login(u, key.get(await challenge())).expect(401);
  });
});
