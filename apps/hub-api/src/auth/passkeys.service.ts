import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomBytes } from "node:crypto";
import { AuditService } from "../audit/audit.service";
import { MailService } from "../mail/mail.service";
import { passkeyAddedEmail } from "../mail/templates";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { AuthService, type TokenPair } from "./auth.service";
import type { PasskeyAddInput, PasskeyLoginInput, PasskeyView } from "./dto/auth.schemas";
import { PASSKEY_ALGS, passkeyAddKey, readClientData, readRegistration, rpIdOf, verifyAssertion, WebAuthnError } from "./webauthn";

const CEREMONY_SECONDS = 5 * 60;
const MAX_PASSKEYS = 20;

const loginKey = (challenge: string): string => `passkey:login:${challenge}`;

/**
 * Passkeys: sign in with a fingerprint, a face or a device PIN instead of password and 2FA code. Off until a person adds one to their own account,
 * which asks for the password (and the 2FA code when 2FA is on), since a passkey replaces both. It works on the panel address it was made on.
 */
@Injectable()
export class PasskeysService {
  private readonly logger = new Logger(PasskeysService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
  ) {}

  async list(userId: string): Promise<PasskeyView[]> {
    const rows = await this.prisma.passkey.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });
    return rows.map(view);
  }

  /** Step one of adding: prove who is asking, and hand the browser what it needs to make the passkey. */
  async beginAdd(userId: string, panelUrl: string | undefined, password: string, code?: string) {
    const rpId = this.rpId(panelUrl);
    const user = await this.auth.confirmIdentity(userId, password, code);
    const own = await this.prisma.passkey.findMany({ where: { userId }, select: { credentialId: true } });
    if (own.length >= MAX_PASSKEYS) throw new BadRequestException(`an account can have ${MAX_PASSKEYS} passkeys; remove one first`);
    const challenge = randomBytes(32).toString("base64url");
    await this.redis.set(passkeyAddKey(userId), challenge, CEREMONY_SECONDS);
    return {
      challenge,
      rp: { id: rpId, name: "Tugra" },
      user: { id: Buffer.from(userId).toString("base64url"), name: user.email, displayName: user.name ?? user.email },
      pubKeyCredParams: PASSKEY_ALGS.map((alg) => ({ type: "public-key" as const, alg })),
      excludeCredentials: own.map((p) => ({ type: "public-key" as const, id: p.credentialId })),
      authenticatorSelection: { residentKey: "required" as const, requireResidentKey: true, userVerification: "required" as const },
      attestation: "none" as const,
      timeout: CEREMONY_SECONDS * 1000,
    };
  }

  /** Step two: keep the passkey the browser made. */
  async finishAdd(userId: string, panelUrl: string | undefined, input: PasskeyAddInput): Promise<PasskeyView> {
    const rpId = this.rpId(panelUrl);
    let made: ReturnType<typeof readRegistration>;
    let origin: string;
    try {
      const client = readClientData(input.clientDataJSON, "webauthn.create");
      if (!(await this.redis.compareAndDelete(passkeyAddKey(userId), client.challenge))) throw new BadRequestException("this took too long; start again");
      origin = client.origin;
      if (rpIdOf(origin) !== rpId || new URL(origin).host !== hostOf(panelUrl)) throw new WebAuthnError("made on another address");
      made = readRegistration(input.attestationObject, origin);
    } catch (e) {
      if (!(e instanceof WebAuthnError)) throw e;
      throw new BadRequestException(`the passkey was not accepted: ${e.message}`);
    }
    try {
      const row = await this.prisma.passkey.create({ data: { userId, name: input.name, origin, ...made, signCount: BigInt(made.signCount) } });
      await this.audit.log({ actor: userId, action: "auth.passkey.added", target: row.id, meta: { name: row.name } });
      await this.tell(userId, row.name);
      return view(row);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new ConflictException("this passkey is already registered");
      throw e;
    }
  }

  async rename(userId: string, id: string, name: string): Promise<PasskeyView> {
    const { count } = await this.prisma.passkey.updateMany({ where: { id, userId }, data: { name } });
    if (!count) throw new NotFoundException("passkey not found");
    return view(await this.prisma.passkey.findUniqueOrThrow({ where: { id } }));
  }

  async remove(userId: string, id: string): Promise<void> {
    const { count } = await this.prisma.passkey.deleteMany({ where: { id, userId } });
    if (!count) throw new NotFoundException("passkey not found");
    await this.audit.log({ actor: userId, action: "auth.passkey.removed", target: id });
  }

  /** Signing in, step one. Nothing is asked and nothing is told: the browser offers the passkeys it has for this host. */
  async beginLogin(panelUrl: string | undefined) {
    const rpId = this.rpId(panelUrl);
    const challenge = randomBytes(32).toString("base64url");
    await this.redis.set(loginKey(challenge), "1", CEREMONY_SECONDS);
    return { challenge, rpId, userVerification: "required" as const, timeout: CEREMONY_SECONDS * 1000 };
  }

  /** Signing in, step two. `asked` is the challenge this browser was given. Every refusal reads the same to the visitor; the audit log names the reason when the passkey is known. */
  async login(input: PasskeyLoginInput, asked: string | undefined): Promise<TokenPair> {
    const passkey = await this.prisma.passkey.findUnique({ where: { credentialId: input.id } });
    try {
      const { challenge } = readClientData(input.clientDataJSON, "webauthn.get");
      if (challenge !== asked) throw new WebAuthnError("another browser asked for this sign-in");
      if (!(await this.redis.compareAndDelete(loginKey(challenge), "1"))) throw new WebAuthnError("unknown or expired challenge");
      if (!passkey) throw new WebAuthnError("unknown passkey");
      if (Buffer.from(input.userHandle, "base64url").toString("utf8") !== passkey.userId) throw new WebAuthnError("the passkey is another account's");
      const signCount = verifyAssertion(input, { publicKey: passkey.publicKey, origin: passkey.origin, signCount: Number(passkey.signCount) });
      // The counter is claimed, so of two requests with one counter value only one signs in.
      const { count } = await this.prisma.passkey.updateMany({ where: { id: passkey.id, signCount: passkey.signCount }, data: { signCount: BigInt(signCount), lastUsedAt: new Date() } });
      if (!count) throw new WebAuthnError("the authenticator's counter went back");
    } catch (e) {
      if (!(e instanceof WebAuthnError)) throw e;
      if (passkey) await this.audit.log({ actor: passkey.userId, action: "auth.login.failed", meta: { reason: "passkey", detail: e.message } });
      throw new UnauthorizedException("the passkey was not accepted");
    }
    await this.audit.log({ actor: passkey.userId, action: "auth.login", meta: { provider: "passkey" } });
    return this.auth.issueTokens(passkey.userId);
  }

  private rpId(panelUrl: string | undefined): string {
    const host = hostOf(panelUrl);
    // The scheme a proxy reports is not reliable; the browser itself refuses passkeys on plain http, and the page's own origin is checked later.
    const id = host ? rpIdOf(`https://${host}`) : null;
    if (!id) throw new BadRequestException("passkeys need the panel to be opened at a domain name over https");
    return id;
  }

  /** A new way into the account is told to its owner, so one that somebody else added is noticed. */
  private async tell(userId: string, passkey: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true } });
    if (!user) return;
    void this.mail.send(user.email, passkeyAddedEmail({ name: user.name, passkey })).catch((e) => this.logger.warn(`the passkey notice was not sent: ${e instanceof Error ? e.message : e}`));
  }
}

/** Host and port of the address the panel was asked at, as a browser writes them (no default port). */
function hostOf(panelUrl: string | undefined): string | null {
  try {
    return new URL(panelUrl!.replace(/^https?:/i, "https:")).host;
  } catch {
    return null;
  }
}

const view = (p: { id: string; name: string; origin: string; createdAt: Date; lastUsedAt: Date | null }): PasskeyView => ({
  id: p.id,
  name: p.name,
  host: new URL(p.origin).host,
  createdAt: p.createdAt.toISOString(),
  lastUsedAt: p.lastUsedAt?.toISOString() ?? null,
});
