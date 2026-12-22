import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type KeyLike } from "jose";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app-config";
import { PrismaService } from "../src/prisma/prisma.service";

// The test IdP listens on loopback, which the SSRF guard always refuses (covered by safe-url's own spec).
jest.mock("../src/notifications/safe-url", () => ({
  ...jest.requireActual("../src/notifications/safe-url"),
  assertSafeUrl: jest.fn().mockResolvedValue(undefined),
}));

describe("OIDC sign-in on the Community edition (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let idp: Server;
  let issuer = "";
  let key: KeyLike;
  let jwk: JWK;
  let nonce = "";
  let challenge = "";
  let tokenBody = "";
  let before: Record<string, unknown> = {};
  let ownerToken = "";
  let previousOwners: string[] = [];
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const domain = "oidc-e2e.test";
  const ownerEmail = `oidc-owner-${run}@tugra.test`;
  const ssoEmail = `jane_x-${run}@${domain}`; // "_" is a wildcard in the ILIKE behind a case-insensitive match
  const decoyEmail = ssoEmail.replace("_", "Z");
  let claimEmail = ssoEmail;
  const ORIGINAL_EDITION = process.env.TUGRA_EDITION;

  beforeAll(async () => {
    process.env.TUGRA_EDITION = "community";
    const pair = await generateKeyPair("RS256");
    key = pair.privateKey;
    jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    idp = createServer((req, res) => {
      const json = (body: unknown) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(body));
      };
      if (req.url === "/.well-known/openid-configuration") {
        return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
      }
      if (req.url === "/jwks") return json({ keys: [jwk] });
      if (req.url === "/token") {
        tokenBody = "";
        req.on("data", (c) => (tokenBody += c));
        req.on("end", () => {
          // A provider that requires PKCE (S256): no code without the verifier of the login that started it.
          const verifier = new URLSearchParams(tokenBody).get("code_verifier") ?? "";
          if (!challenge || createHash("sha256").update(verifier).digest("base64url") !== challenge) {
            res.statusCode = 400;
            return json({ error: "invalid_grant" });
          }
          void new SignJWT({ nonce, email: claimEmail, email_verified: true, name: "Jane" })
            .setProtectedHeader({ alg: "RS256", kid: "k1" })
            .setIssuer(issuer)
            .setAudience("cid")
            .setSubject("jane")
            .setIssuedAt()
            .setExpirationTime("5m")
            .sign(key)
            .then((id_token) => json({ id_token, access_token: "at" }));
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
    issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    configureApp(app); // the real bootstrap's routing: the sign-in routes must answer at the bare path
    await app.init();
    const s = await prisma.instanceSettings.findUniqueOrThrow({ where: { id: "singleton" } });
    before = {
      oidcEnabled: s.oidcEnabled,
      oidcIssuer: s.oidcIssuer,
      oidcClientId: s.oidcClientId,
      oidcClientSecretEnc: s.oidcClientSecretEnc,
      oidcAllowedDomains: s.oidcAllowedDomains,
    };
    const reg = await request(app.getHttpServer()).post("/api/v1/auth/register").send({ email: ownerEmail, password: "supersecret123", name: "Owner" }).expect(201);
    ownerToken = reg.body.tokens.accessToken;
    previousOwners = (await prisma.user.findMany({ where: { isInstanceOwner: true }, select: { id: true } })).map((u) => u.id);
    await prisma.user.update({ where: { id: reg.body.user.id }, data: { isInstanceOwner: true } });
  });

  afterAll(async () => {
    await prisma.instanceSettings.update({ where: { id: "singleton" }, data: before });
    const users = await prisma.user.findMany({ where: { email: { in: [ownerEmail, ssoEmail, decoyEmail] } }, include: { memberships: true } });
    await prisma.team.deleteMany({ where: { id: { in: users.flatMap((u) => u.memberships.map((m) => m.teamId)) } } });
    await prisma.user.deleteMany({ where: { id: { in: users.map((u) => u.id) } } });
    if (previousOwners.length) await prisma.user.updateMany({ where: { id: { in: previousOwners } }, data: { isInstanceOwner: true } });
    await app.close();
    await new Promise((r) => idp.close(r));
    if (ORIGINAL_EDITION === undefined) delete process.env.TUGRA_EDITION;
    else process.env.TUGRA_EDITION = ORIGINAL_EDITION;
  });

  const http = () => request(app.getHttpServer());
  const setCookies = (res: request.Response) => ([] as string[]).concat(res.headers["set-cookie"] ?? []);

  it("the owner configures it, the login page offers it, and a new user signs in through it", async () => {
    const saved = await http()
      .patch("/api/v1/instance/oidc")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ oidcEnabled: true, oidcIssuer: issuer, oidcClientId: "cid", oidcClientSecret: "shh", oidcAllowedDomains: [domain] })
      .expect(200);
    expect(saved.body).toEqual({ oidcEnabled: true, oidcIssuer: issuer, oidcClientId: "cid", oidcAllowedDomains: [domain], clientSecretSet: true, redirectUri: expect.stringMatching(/\/auth\/oidc\/callback$/) });
    await http().get("/api/v1/instance/oidc").set("Authorization", `Bearer ${ownerToken}`).expect(200);

    const status = await http().get("/api/v1/instance/status").expect(200);
    expect(status.body).toMatchObject({ edition: "community", ssoEnabled: true, authProviders: { oidc: true } });

    const start = await http().get("/auth/oidc").expect(302);
    const authorize = new URL(start.headers.location as string);
    expect(authorize.origin + authorize.pathname).toBe(`${issuer}/authorize`);
    nonce = authorize.searchParams.get("nonce")!;
    challenge = authorize.searchParams.get("code_challenge") ?? "";
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe(saved.body.redirectUri); // what the panel tells the owner to register
    const state = encodeURIComponent(authorize.searchParams.get("state")!);
    const callbackPath = new URL(saved.body.redirectUri).pathname.replace(/^\/api/, ""); // the web proxy strips /api
    const bind = setCookies(start).find((c) => c.startsWith("tg_oauth_state="));
    expect(bind).toMatch(/HttpOnly/i);

    // Another browser (no binding cookie) cannot finish this login.
    const foreign = await http().get(`/auth/oidc/callback?code=c&state=${state}`).expect(302);
    expect(foreign.headers.location).toContain("/login?error=sso_origin");
    expect(setCookies(foreign).some((c) => c.startsWith("tg_access="))).toBe(false);

    const done = await http().get(`${callbackPath}?code=c&state=${state}`).set("Cookie", bind!.split(";")[0]).expect(302);
    expect(done.headers.location).toMatch(/\/oauth\/callback$/);
    expect(new URLSearchParams(tokenBody).get("client_secret")).toBe("shh");
    const access = setCookies(done).find((c) => c.startsWith("tg_access="))!;
    const me = await http().get("/api/v1/auth/me").set("Cookie", access.split(";")[0]).expect(200);
    expect(JSON.stringify(me.body)).toContain(ssoEmail);
  });

  it("a provider that sends the address in another letter case opens the same account, never a look-alike one", async () => {
    const jane = await prisma.user.findUniqueOrThrow({ where: { email: ssoEmail } });
    await prisma.user.create({ data: { email: decoyEmail, password: "x" } });
    claimEmail = ssoEmail.toUpperCase();
    const start = await http().get("/auth/oidc").expect(302);
    const u = new URL(start.headers.location as string);
    nonce = u.searchParams.get("nonce")!;
    challenge = u.searchParams.get("code_challenge") ?? "";
    const bind = setCookies(start).find((c) => c.startsWith("tg_oauth_state="))!;
    const done = await http().get(`/auth/oidc/callback?code=c&state=${encodeURIComponent(u.searchParams.get("state")!)}`).set("Cookie", bind.split(";")[0]).expect(302);
    claimEmail = ssoEmail;
    const access = setCookies(done).find((c) => c.startsWith("tg_access="))!;
    const me = await http().get("/api/v1/auth/me").set("Cookie", access.split(";")[0]).expect(200);
    expect(JSON.stringify(me.body)).toContain(jane.id);
    expect(await prisma.user.count({ where: { email: claimEmail.toUpperCase() } })).toBe(0);
  });

  it("a member who does not own the instance still cannot read or change the configuration", async () => {
    const jane = await prisma.user.findUniqueOrThrow({ where: { email: ssoEmail } });
    expect(jane.isInstanceOwner).toBe(false);
    const start = await http().get("/auth/oidc").expect(302);
    const u = new URL(start.headers.location as string);
    nonce = u.searchParams.get("nonce")!;
    challenge = u.searchParams.get("code_challenge") ?? "";
    const bind = setCookies(start).find((c) => c.startsWith("tg_oauth_state="))!;
    const done = await http().get(`/auth/oidc/callback?code=c&state=${encodeURIComponent(u.searchParams.get("state")!)}`).set("Cookie", bind.split(";")[0]).expect(302);
    const token = setCookies(done).find((c) => c.startsWith("tg_access="))!.split(";")[0].slice("tg_access=".length);
    await http().get("/api/v1/instance/oidc").set("Authorization", `Bearer ${token}`).expect(403);
    await http().patch("/api/v1/instance/oidc").set("Authorization", `Bearer ${token}`).send({ oidcEnabled: false }).expect(403);
  });

  it("switched off, the login route no longer reaches the provider", async () => {
    await http().patch("/api/v1/instance/oidc").set("Authorization", `Bearer ${ownerToken}`).send({ oidcEnabled: false }).expect(200);
    const start = await http().get("/auth/oidc").expect(302);
    expect(start.headers.location).toContain("/login?error=sso_unconfigured");
    expect((await http().get("/api/v1/instance/status").expect(200)).body.ssoEnabled).toBe(false);
  });
});
