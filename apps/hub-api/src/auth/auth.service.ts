import { setupCodeExpired } from "./setup-code";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { ConfigService } from "@nestjs/config";
import { Prisma, Role, ServerStatus, type User, VerificationPurpose } from "@prisma/client";
import * as argon2 from "argon2";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { passkeyAddKey } from "./webauthn";
import { CryptoService } from "../crypto/crypto.service";
import { AuditService } from "../audit/audit.service";
import { MailService } from "../mail/mail.service";
import { isPublicIp, isIpv6, observedPublicIpFromUrl } from "../common/observed-ip";
import {
  resetPasswordEmail,
  verifyEmail as verifyEmailTemplate,
  emailChangeNoticeEmail,
} from "../mail/templates";
import { InstanceSettingsService } from "../instance/instance-settings.service";
import { TotpService } from "./totp.service";
import { generateRecoveryCodes, recoveryHashInput } from "./recovery-codes";
import { hashToken } from "../api-tokens/api-token.util";
import { webBaseUrl } from "../common/web-url";
import { DEFAULT_CLEANUP_DATA } from "../server-ops/cleanup-defaults";

/** Name of the personal team created with an account. Never derived from the person's name; onboarding asks the owner for the real team/company name. */
const DEFAULT_TEAM_NAME = "My Team";

/**
 * Name of a new account's personal team. The instance owner is asked for the real team name by the first-run
 * wizard, so theirs starts neutral; every later sign-up (invite, GitHub, OIDC) gets no such prompt, so they keep a
 * personalised name and the team selector never fills with identical "My Team" entries.
 */
function personalTeamName(name: string | null | undefined, isInstanceOwner: boolean): string {
  return !isInstanceOwner && name ? `${name}'s Team` : DEFAULT_TEAM_NAME;
}

const ACCESS_TTL = "15m";
const REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60;
/** How long a just-rotated refresh token is recognised as "raced, not stolen". Two browser tabs (or a laptop waking
 *  up) refresh with the same cookie at the same moment; the loser must not revoke the whole family. It still gets
 *  no tokens: it is told the session was already rotated and retries with the cookie the winner set. */
const REFRESH_REUSE_GRACE_SECONDS = 30;

// Per-email login defence (complements the per-IP throttle, which shared NAT egress can defeat).
// A high per-email burst backstop that never trips for a human but caps a scripted flood; the
// LOCKOUT below (kept lower) is the primary brute-force defence and stays reachable first.
const LOGIN_RATE_MAX = 20; // login attempts per email per window before a soft 429
const LOGIN_RATE_WINDOW = 60; // seconds
const LOCKOUT_THRESHOLD = 10; // failed attempts within the window → temporary lock
const LOCKOUT_WINDOW = 15 * 60; // 900s — both the fail-counter window and the lock duration (bounded, auto-clears)

// Password reset: short-lived emailed token + a per-email request cap.
const PASSWORD_RESET_TTL_MS = 45 * 60 * 1000; // 45 min (matches the email copy)
const PASSWORD_RESET_RATE_MAX = 5; // reset requests per email per window before a soft 429
const PASSWORD_RESET_RATE_WINDOW = 60; // seconds

// Email verification: a longer-lived emailed token (people verify hours later, from another device).
const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/** Constant-time comparison of a provided setup code against the expected one. Compares SHA-256 digests so
 *  it is fixed-time regardless of the two lengths (timingSafeEqual itself requires equal-length buffers and
 *  a length mismatch would otherwise leak via an early throw). */
function setupCodeMatches(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string | null;
  twoFaEnabled: boolean;
  emailVerified: boolean;
  uiMode: string;
  isInstanceOwner: boolean;
  /** The user's own IANA display zone; null = follows the hub default. */
  timezone: string | null;
  /** What the panel actually uses: own zone, else the hub default, else UTC. */
  effectiveTimezone: string;
  /** The hub-wide default alone (UTC when none was chosen), for the "Hub default (...)" choice in the picker. */
  hubTimezone: string;
}

interface RefreshPayload {
  sub: string;
  jti: string;
  family: string;
  type: "refresh";
  gen?: number; // refresh generation at issue time; a bump (logout-all / password change) revokes older ones. Absent on legacy tokens ⇒ 0.
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly crypto: CryptoService,
    private readonly totp: TotpService,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
    private readonly mail: MailService,
    private readonly instanceSettings: InstanceSettingsService,
  ) {}

  /**
   * The UI mode a newly-created account starts in. `DEFAULT_UI_MODE=home` (set by `install.sh --home` on a
   * turnkey/home box) starts accounts in the simple Home launcher; anything else falls back to the schema
   * default ("fleet"). Applied uniformly to password, GitHub and OIDC account creation so the box's intent
   * holds regardless of how the owner signs up. The owner can still switch during onboarding or in Settings.
   */
  private defaultUiMode(): "home" | "fleet" {
    return this.config.get<string>("DEFAULT_UI_MODE") === "home" ? "home" : "fleet";
  }

  // ---- registration / login ------------------------------------------------

  /**
   * Enforce the registration gate for a NEW account (`register` + first OAuth sign-in). Once the instance
   * is initialized and self-service registration is closed, only an email with a pending team invitation
   * may create an account. The very first user (initializedAt still null) is always allowed and becomes
   * the instance owner (see the atomic claim in register/loginWithGithub).
   */
  private async assertRegistrationAllowed(email: string): Promise<void> {
    const s = await this.instanceSettings.get();
    if (s.initializedAt != null && !s.allowRegistration && !(await this.hasPendingInvite(email))) {
      throw new ForbiddenException("registration is disabled — ask an admin to invite you");
    }
  }

  /**
   * Turnkey single-box install: when LOCAL_AGENT_ENROLL_TOKEN is configured, provision the
   * local box as the first server ("This machine") in the SAME transaction as the first-owner claim,
   * pre-seeded with the agent's enroll token so the bundled local agent enrolls within seconds — the operator
   * never pastes an install command. A no-op when the token is unset (every manual/remote install today), so
   * existing behavior is unchanged. Runs only in a first-user branch, so it provisions at most once.
   */
  private async provisionLocalServer(tx: Prisma.TransactionClient, teamId: string, observedUrl?: string): Promise<void> {
    const token = this.config.get<string>("LOCAL_AGENT_ENROLL_TOKEN");
    if (!token) return;
    // A reachable address for "This machine", chosen with NO outbound probe (trust-wedge: no IP phone-home):
    //   1. LOCAL_SERVER_PUBLIC_IP — install.sh's explicit pin (--public-ip, or the opt-in --detect-public-ip).
    //   2. the host the owner's browser used to reach the panel on THIS claim request — if it is a public IP
    //      literal. The owner literally connected to it, so it is reachable; far better than letting the first
    //      agent report its in-container docker-bridge source IP (172.18.x) and dead-link every deployed URL.
    // Absent both, leave it null and let observed-IP hygiene fill it from a later agent report. Values are
    // re-validated (isPublicIp), so a blank/private/garbage pin or a DNS-name host is simply ignored.
    const pinIp = this.config.get<string>("LOCAL_SERVER_PUBLIC_IP")?.trim();
    let ip: string | null = pinIp && isPublicIp(pinIp) ? pinIp : null;
    let ipSource: "manual" | "observed" = "manual"; // used only when `ip` is set; the pin path is "manual"
    if (!ip) {
      const observed = observedPublicIpFromUrl(observedUrl);
      if (observed) {
        ip = observed;
        ipSource = "observed"; // outranked only by the host's own interface / cloud metadata (reconcileReportedIp), never by a LAN fallback
      }
    }
    // Route by family so a v6 address lands in publicIpv6, never the IPv4 column.
    const ipData = ip ? (isIpv6(ip) ? { publicIpv6: ip, ipv6Source: ipSource } : { publicIp: ip, ipSource }) : {};
    await tx.server.create({
      data: {
        name: "This machine",
        teamId,
        enrollToken: token,
        // 24h to enroll (vs the 1h manual token): the local agent may start a little after the hub on first boot.
        enrollTokenExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        status: ServerStatus.PENDING,
        isLocal: true,
        ...ipData,
        // Mirror ServersService DEFAULT_CAPABILITIES (least privilege — the interactive terminal is opt-in).
        capabilities: ["deploy", "database", "backup", "cleanup", "bulk", "schedule", "patch", "logs"],
        // Disk hygiene on by default (mirrors ServersService.insertServer): daily scoped, rollback-safe prune
        // plus a run whenever disk reaches 80%. The scheduler registers it within 5 minutes.
        ...DEFAULT_CLEANUP_DATA,
      },
    });
  }

  /**
   * First-run claim gate. When SETUP_CODE is configured AND the instance is not yet initialized, the very
   * first account can only be created with the matching code — closing the window where a random visitor
   * who reaches a freshly-installed box on a LAN/public IP claims the owner account. A no-op once the
   * instance is initialized (the code is irrelevant after the owner is claimed) or when no code is set
   * (dev/e2e/existing installs are unchanged). `canSupplyCode` is false for OAuth/OIDC first sign-in — those
   * flows can't carry a code, so they are refused during bootstrap and the owner must claim via the setup
   * form first. The compare is constant-time over SHA-256 digests (no length leak, no early-exit).
   */
  private async assertSetupCode(provided: string | undefined, canSupplyCode: boolean): Promise<void> {
    const expected = this.config.get<string>("SETUP_CODE");
    if (!expected) return; // no code configured → unchanged behavior
    const s = await this.instanceSettings.get();
    if (s.initializedAt != null) return; // already bootstrapped → code no longer applies
    if (!canSupplyCode) {
      throw new ForbiddenException("this instance needs first-run setup — create the owner account with the setup code first");
    }
    // a code past its time claims nothing, even when it matches (checked first: an expired code is never compared)
    if (setupCodeExpired(this.config.get<string>("SETUP_CODE_NOT_AFTER"), Date.now())) {
      throw new UnauthorizedException("the setup code has expired: set a new one on the server and restart the hub");
    }
    if (!provided || !setupCodeMatches(provided, expected)) {
      throw new UnauthorizedException("invalid setup code");
    }
  }

  /** A non-expired team invitation for this email = a pending invite (accepted invites are deleted).
   *  Invites are stored lowercased (TeamsService.invite) and matched case-insensitively everywhere else
   *  (accept/decline/list), so normalize here too — otherwise a mixed-case invitee is wrongly gated. */
  private async hasPendingInvite(email: string): Promise<boolean> {
    const invite = await this.prisma.teamInvitation.findFirst({
      where: { email: email.trim().toLowerCase(), expiresAt: { gt: new Date() } },
    });
    return !!invite;
  }

  async register(
    email: string,
    password: string,
    name?: string,
    setupCode?: string,
    observedUrl?: string, // the panel URL the owner's browser used — pins the single-box server's reachable IP
    timezone?: string, // the registering browser's IANA zone; the first user's becomes the hub default
  ): Promise<{ user: PublicUser; tokens: TokenPair }> {
    if (await this.emailTaken(email)) {
      throw new ConflictException("email already registered");
    }
    await this.assertRegistrationAllowed(email); // gate closed self-service signups (invites bypass)
    await this.assertSetupCode(setupCode, true); // first-run owner-claim gate (no-op unless bootstrapping w/ a code)

    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });

    const user = await this.prisma.$transaction(async (tx) => {
      // Atomically elect the FIRST user as the instance owner: only the racer whose UPDATE flips the still-null
      // initializedAt (count === 1) is the owner. In the same transaction as the create, so a rollback undoes
      // the claim (never locks the instance "initialized" with no owner).
      const firstUser =
        (await tx.instanceSettings.updateMany({ where: { id: "singleton", initializedAt: null }, data: { initializedAt: new Date() } })).count === 1;
      // The owner's browser zone becomes the hub-wide default, unless one is already set (installer / earlier owner).
      if (firstUser && timezone) {
        await tx.instanceSettings.updateMany({ where: { id: "singleton", defaultTimezone: null }, data: { defaultTimezone: timezone } });
      }
      const created = await tx.user.create({
        data: { email, password: passwordHash, name: name ?? null, isInstanceOwner: firstUser, uiMode: this.defaultUiMode() },
      });
      const team = await tx.team.create({
        data: { name: personalTeamName(name, firstUser) },
      });
      await tx.membership.create({
        data: { userId: created.id, teamId: team.id, role: Role.OWNER },
      });
      if (firstUser) await this.provisionLocalServer(tx, team.id, observedUrl); // turnkey single-box: auto-add "This machine"
      return created;
    });

    await this.audit.log({ actor: user.id, action: "auth.register" });
    const tokens = await this.issueTokens(user.id);
    // The account is usable immediately (logged in but unverified); enforcement (if enabled) and the
    // web banner nudge the user to confirm. We await the token persistence (fast, fail-soft) but the
    // SMTP send itself stays fire-and-forget inside the helper, so register latency isn't SMTP-bound.
    await this.sendEmailVerification(user.id, user.email, user.name).catch(() => undefined);
    return { user: this.toPublicUser(user, await this.hubTimezone()), tokens };
  }

  /**
   * Every account using this address, compared without ASCII letter case. The database match is only a prefilter:
   * `insensitive` is an ILIKE, where the `_` of `john_doe@…` matches any character, so each row is compared again here.
   * ASCII only, so a look-alike such as U+212A (Kelvin sign) never becomes "k".
   */
  private async accountsWithEmail(email: string): Promise<User[]> {
    const fold = (v: string) => v.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const rows = await this.prisma.user.findMany({ where: { email: { equals: email, mode: "insensitive" } } });
    return rows.filter((u) => fold(u.email) === fold(email));
  }

  /** Whether another account holds this address, in any letter case: a second one differing only in case could catch the
   *  provider sign-ins of the first (see findByVouchedEmail). */
  private async emailTaken(email: string, exceptUserId?: string): Promise<boolean> {
    const exact = await this.prisma.user.findUnique({ where: { email } });
    if (exact) return exact.id !== exceptUserId;
    return (await this.accountsWithEmail(email)).some((u) => u.id !== exceptUserId);
  }

  /**
   * The account a provider-vouched email belongs to: the exact address, else the one that differs only in letter case
   * (providers send `Jane@Corp.io` for an account registered as `jane@corp.io`; without this they would get a second,
   * empty account). Several such accounts, left from before emailTaken, are refused rather than guessed.
   */
  private async findByVouchedEmail(email: string): Promise<User | null> {
    const exact = await this.prisma.user.findUnique({ where: { email } });
    if (exact) return exact;
    const same = await this.accountsWithEmail(email);
    if (same.length > 1) throw new ConflictException("several accounts use this email address in different letter case");
    return same[0] ?? null;
  }

  /**
   * Log a user in from a verified OAuth email. Creates the account (+ default
   * team) on first sign-in, reusing the register flow. OAuth users get a random
   * unusable password hash — they can't password-login, only via the provider.
   */
  async loginWithGithub(email: string, name?: string): Promise<TokenPair> {
    let user = await this.findByVouchedEmail(email);
    if (!user) {
      // A NEW OAuth account is a registration → same gate + first-user ownership as password register.
      // (Existing users fall through to the `else` login path and are never gated.)
      await this.assertRegistrationAllowed(email);
      await this.assertSetupCode(undefined, false); // bootstrapping w/ a setup code → owner must claim via the form first
      const passwordHash = await argon2.hash(randomUUID(), { type: argon2.argon2id });
      user = await this.prisma.$transaction(async (tx) => {
        const firstUser =
          (await tx.instanceSettings.updateMany({ where: { id: "singleton", initializedAt: null }, data: { initializedAt: new Date() } })).count === 1;
        const created = await tx.user.create({
          // OAuth emails are provider-verified, so the account starts verified.
          data: { email, password: passwordHash, name: name ?? null, emailVerified: true, emailVerifiedAt: new Date(), isInstanceOwner: firstUser, uiMode: this.defaultUiMode() },
        });
        const team = await tx.team.create({
          data: { name: personalTeamName(name, firstUser) },
        });
        await tx.membership.create({
          data: { userId: created.id, teamId: team.id, role: Role.OWNER },
        });
        if (firstUser) await this.provisionLocalServer(tx, team.id); // turnkey single-box: auto-add "This machine"
        return created;
      });
      await this.audit.log({ actor: user.id, action: "auth.register", meta: { provider: "github" } });
    } else if (!user.emailVerified) {
      // GitHub proves the user owns this email — heal a pre-existing password account that never
      // verified (otherwise enforcement would block someone who just proved email ownership).
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: { emailVerified: true, emailVerifiedAt: new Date() },
      });
    }
    await this.audit.log({ actor: user.id, action: "auth.login", meta: { provider: "github" } });
    return this.issueTokens(user.id);
  }

  /**
   * Log a user in from a verified OIDC (SSO) identity — the single-sign-on flow. Mirrors
   * loginWithGithub, but JIT-provisioning of a NEW account is gated by the instance's OIDC domain
   * allowlist (when non-empty) instead of allowRegistration: the owner-configured IdP is the authority
   * on who may sign in, so an enterprise can enable SSO auto-provisioning without opening self-service
   * password registration. An empty allowlist means no domain restriction. Existing users always log in
   * (a pre-existing unverified password account is healed, since the IdP proves email ownership).
   */
  async loginWithOidc(email: string, name: string | undefined, allowedDomains: string[]): Promise<TokenPair> {
    let user = await this.findByVouchedEmail(email);
    if (!user) {
      // JIT gate: the email domain must be on the allowlist (when one is configured). This is the ONLY
      // gate for SSO — allowRegistration does not apply (the IdP already authorized this identity).
      const domain = email.split("@")[1]?.toLowerCase();
      if (allowedDomains.length > 0 && (!domain || !allowedDomains.includes(domain))) {
        throw new ForbiddenException("your email domain is not permitted to sign in");
      }
      await this.assertSetupCode(undefined, false); // bootstrapping w/ a setup code → owner must claim via the form first
      const passwordHash = await argon2.hash(randomUUID(), { type: argon2.argon2id });
      user = await this.prisma.$transaction(async (tx) => {
        const firstUser =
          (await tx.instanceSettings.updateMany({ where: { id: "singleton", initializedAt: null }, data: { initializedAt: new Date() } })).count === 1;
        const created = await tx.user.create({
          // OIDC identities are provider-verified, so the account starts verified.
          data: { email, password: passwordHash, name: name ?? null, emailVerified: true, emailVerifiedAt: new Date(), isInstanceOwner: firstUser, uiMode: this.defaultUiMode() },
        });
        const team = await tx.team.create({
          data: { name: personalTeamName(name, firstUser) },
        });
        await tx.membership.create({
          data: { userId: created.id, teamId: team.id, role: Role.OWNER },
        });
        if (firstUser) await this.provisionLocalServer(tx, team.id); // turnkey single-box: auto-add "This machine"
        return created;
      });
      await this.audit.log({ actor: user.id, action: "auth.register", meta: { provider: "oidc" } });
    } else if (!user.emailVerified) {
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: { emailVerified: true, emailVerifiedAt: new Date() },
      });
    }
    await this.audit.log({ actor: user.id, action: "auth.login", meta: { provider: "oidc" } });
    return this.issueTokens(user.id);
  }

  async login(
    email: string,
    password: string,
    totp?: string,
  ): Promise<{ tokens: TokenPair; recoveryLow?: true } | { twoFaRequired: true }> {
    const key = email.toLowerCase();

    // Temporary lockout after too many recent failures — bounded (auto-clears in 15 min) so a
    // guesser can't hammer forever, while a locked-out legit user recovers without operator help.
    if (await this.redis.get(`lock:${key}`)) {
      throw new HttpException("account temporarily locked — try again later", 423); // 423 Locked
    }
    // Per-email burst guard over a short fixed window, independent of the per-IP throttle.
    if ((await this.redis.incr(`rate:login:${key}`, LOGIN_RATE_WINDOW)) > LOGIN_RATE_MAX) {
      throw new HttpException("too many login attempts — slow down", HttpStatus.TOO_MANY_REQUESTS);
    }

    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      // Count the miss too so the lock/rate behaviour is identical whether or not the email
      // exists (no account enumeration via lockout timing) — same generic error either way.
      await this.registerLoginFailure(key);
      throw new UnauthorizedException("invalid credentials");
    }

    const valid = await argon2.verify(user.password, password);
    if (!valid) {
      await this.registerLoginFailure(key);
      await this.audit.log({
        actor: user.id,
        action: "auth.login.failed",
        meta: { reason: "bad_password" },
      });
      throw new UnauthorizedException("invalid credentials");
    }

    let recoveryLow = false;
    if (user.twoFaEnabled) {
      if (!totp) {
        return { twoFaRequired: true };
      }
      const result = await this.verifyTwoFactorCode(user, totp);
      await this.auditFactor(user.id, result);
      if (!result.ok) {
        await this.registerLoginFailure(key);
        await this.audit.log({
          actor: user.id,
          action: "auth.login.failed",
          meta: { reason: "bad_totp" },
        });
        throw new UnauthorizedException("invalid 2FA code");
      }
      // A recovery code was spent (remaining !== null) and few remain → nudge the user.
      recoveryLow = result.remaining !== null && result.remaining <= 2;
    }

    // Success — clear the failure counter so an earlier typo streak doesn't linger.
    await this.redis.del(`fail:${key}`);
    await this.audit.log({ actor: user.id, action: "auth.login" });
    const tokens = await this.issueTokens(user.id);
    return recoveryLow ? { tokens, recoveryLow: true } : { tokens };
  }

  // ---- tokens (rotation + reuse detection) ---------------------------------

  async issueTokens(userId: string, family?: string): Promise<TokenPair> {
    const fam = family ?? randomUUID();
    const jti = randomUUID();
    // Stamp the token with the user's current refresh generation so a later bump revokes it.
    const gen = await this.currentGen(userId);

    const accessToken = await this.jwt.signAsync(
      { sub: userId, type: "access" },
      {
        secret: this.config.get<string>("JWT_ACCESS_SECRET"),
        expiresIn: ACCESS_TTL,
      },
    );
    const refreshToken = await this.jwt.signAsync(
      { sub: userId, jti, family: fam, type: "refresh", gen },
      {
        secret: this.config.get<string>("JWT_REFRESH_SECRET"),
        expiresIn: REFRESH_TTL_SECONDS,
      },
    );

    await this.redis.set(`rt:${jti}`, userId, REFRESH_TTL_SECONDS);
    await this.redis.sadd(`rtfam:${fam}`, jti);
    await this.redis.expire(`rtfam:${fam}`, REFRESH_TTL_SECONDS);

    return { accessToken, refreshToken };
  }

  /** The user's current refresh generation (0 if never bumped). Bumping it (logout-all /
   *  password change) invalidates every token stamped with an older generation. */
  private async currentGen(userId: string): Promise<number> {
    return Number(await this.redis.get(`rtgen:${userId}`)) || 0;
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    let payload: RefreshPayload;
    try {
      payload = await this.jwt.verifyAsync<RefreshPayload>(refreshToken, {
        secret: this.config.get<string>("JWT_REFRESH_SECRET"),
      });
    } catch {
      throw new UnauthorizedException("invalid refresh token");
    }
    if (payload.type !== "refresh") {
      throw new UnauthorizedException("invalid token type");
    }

    const stored = await this.redis.get(`rt:${payload.jti}`);
    if (!stored && (await this.redis.get(`rtused:${payload.jti}`))) {
      // Rotated moments ago by a concurrent refresh of the same session: no tokens, no revocation.
      throw new UnauthorizedException({ statusCode: 401, code: "refresh_rotated", message: "session already refreshed" });
    }
    if (!stored) {
      // Reuse (or already-revoked): nuke the whole family.
      await this.revokeFamily(payload.family);
      await this.audit.log({
        actor: payload.sub,
        action: "auth.refresh.reuse_detected",
        meta: { family: payload.family },
      });
      throw new UnauthorizedException("refresh token reuse detected");
    }

    // Global revocation gate: a logout-all / password change bumps the user's generation, so any
    // token stamped with an older gen is dead — including ones never individually tracked (e.g.
    // tokens minted before this mechanism, whose gen is absent ⇒ 0).
    if ((payload.gen ?? 0) < (await this.currentGen(payload.sub))) {
      await this.redis.del(`rt:${payload.jti}`);
      await this.redis.srem(`rtfam:${payload.family}`, payload.jti);
      throw new UnauthorizedException("session revoked");
    }

    // Rotate: invalidate the used token, issue a new pair in the same family. Remember the used jti briefly so a
    // concurrent refresh with the same cookie is recognised as a race instead of a replay.
    await this.redis.set(`rtused:${payload.jti}`, "1", REFRESH_REUSE_GRACE_SECONDS);
    await this.redis.del(`rt:${payload.jti}`);
    await this.redis.srem(`rtfam:${payload.family}`, payload.jti);
    return this.issueTokens(payload.sub, payload.family);
  }

  async logout(refreshToken: string): Promise<void> {
    try {
      const payload = await this.jwt.verifyAsync<RefreshPayload>(refreshToken, {
        secret: this.config.get<string>("JWT_REFRESH_SECRET"),
      });
      await this.revokeFamily(payload.family);
      await this.audit.log({ actor: payload.sub, action: "auth.logout" });
    } catch {
      // Logging out with an invalid/expired token is a no-op.
    }
  }

  /** Revoke EVERY active session for a user (all families/devices) by bumping their refresh
   *  generation: refresh() then rejects any token stamped with an older gen. This catches tokens
   *  the hub never individually tracked — including any minted before this mechanism existed —
   *  because revocation is by generation, not by an index that such tokens are missing from. The
   *  now-orphaned rt:/rtfam: keys expire via their own TTL; the caller's access token still lives
   *  until it expires (short TTL). */
  async logoutAll(userId: string): Promise<void> {
    await this.redis.incr(`rtgen:${userId}`);
    await this.audit.log({ actor: userId, action: "auth.logout_all" });
  }

  /** Revoke every session except the caller's device: bump the refresh generation (all older tokens die), then
   *  re-issue this device a fresh pair so the user who asked isn't bounced to the login screen. */
  async revokeOtherSessions(userId: string): Promise<TokenPair> {
    await this.logoutAll(userId);
    return this.issueTokens(userId);
  }

  private async revokeFamily(family: string): Promise<void> {
    const members = await this.redis.smembers(`rtfam:${family}`);
    await this.redis.del(
      `rtfam:${family}`,
      ...members.map((jti) => `rt:${jti}`),
    );
  }

  /** Record a failed login for this email and trip a temporary lock once too many pile up in
   *  the window. Keyed by email (lowercased) so the lock survives an attacker rotating IPs. */
  private async registerLoginFailure(emailKey: string): Promise<void> {
    const fails = await this.redis.incr(`fail:${emailKey}`, LOCKOUT_WINDOW);
    if (fails >= LOCKOUT_THRESHOLD) {
      await this.redis.set(`lock:${emailKey}`, "1", LOCKOUT_WINDOW);
    }
  }

  // ---- 2FA -----------------------------------------------------------------

  async setup2FA(
    userId: string,
  ): Promise<{ otpauthUrl: string; qrDataUrl: string }> {
    const user = await this.requireUser(userId);
    // Refuse to re-run setup on an account that already has 2FA enabled: overwriting twoFaSecret with a
    // fresh secret (and twoFaEnabled:false) would silently DISABLE the victim's working 2FA with nothing
    // but a live session. Disabling must go through the password/TOTP-gated disable path first.
    if (user.twoFaEnabled) {
      throw new ConflictException("2FA is already enabled — disable it first to re-enroll");
    }
    const secret = this.totp.generateSecret();
    // A new enrollment: bump the version so a code verified against the previous secret can neither enable this one nor be
    // claimed against it. Conditional on still being un-enabled (a concurrent enable must not be overwritten).
    const started = await this.prisma.user.updateMany({
      where: { id: userId, twoFaEnabled: false },
      data: { twoFaSecret: this.crypto.encrypt(secret), twoFaEnabled: false, twoFaLastStep: null, twoFaEnrollVersion: { increment: 1 } },
    });
    if (started.count !== 1) throw new ConflictException("2FA is already enabled — disable it first to re-enroll");
    const otpauthUrl = this.totp.keyUri(user.email, secret);
    return { otpauthUrl, qrDataUrl: await this.totp.qrDataUrl(otpauthUrl) };
  }

  async enable2FA(userId: string, token: string): Promise<{ recoveryCodes: string[] }> {
    const user = await this.requireUser(userId);
    // Enabling is a transition OUT of "pending enrollment" only. On an account that already has 2FA this endpoint would
    // otherwise accept an in-window code, hand out a fresh set of recovery codes and rewrite the replay counter.
    if (user.twoFaEnabled) throw new ConflictException("2FA is already enabled");
    if (!user.twoFaSecret) {
      throw new UnauthorizedException("2FA not set up");
    }
    const secret = this.crypto.decrypt(user.twoFaSecret);
    const step = this.totp.matchStep(token, secret);
    if (step === null) {
      throw new UnauthorizedException("invalid 2FA code");
    }
    // Issue 10 one-time recovery codes; return them in plaintext ONCE (only their hashes
    // are stored). Replace any codes from a previous 2FA setup.
    const recoveryCodes = generateRecoveryCodes(10);
    await this.prisma.$transaction(async (tx) => {
      // Conditional on the exact enrollment that was verified (secret + version) still being pending, and never lowering the
      // replay counter. The code that proved possession is spent: it cannot then be replayed as a login code.
      const enabled = await tx.user.updateMany({
        where: {
          id: userId,
          twoFaEnabled: false,
          twoFaSecret: user.twoFaSecret,
          twoFaEnrollVersion: user.twoFaEnrollVersion ?? 0,
          OR: [{ twoFaLastStep: null }, { twoFaLastStep: { lt: step } }],
        },
        data: { twoFaEnabled: true, twoFaEnabledAt: new Date(), twoFaLastStep: step },
      });
      if (enabled.count !== 1) throw new ConflictException("the 2FA enrollment changed while it was being confirmed - start the setup again");
      await tx.twoFactorRecoveryCode.deleteMany({ where: { userId } });
      await tx.twoFactorRecoveryCode.createMany({
        data: recoveryCodes.map((code) => ({ userId, enrollmentVersion: user.twoFaEnrollVersion ?? 0, codeHash: this.crypto.hmac(recoveryHashInput(userId, code)) })),
      });
    });
    await this.audit.log({ actor: userId, action: "auth.2fa.enabled" });
    return { recoveryCodes };
  }

  /**
   * Verify a 2FA code against the user's TOTP secret, falling back to a one-time recovery code of THIS enrollment (consumed
   * atomically via updateMany so two concurrent attempts can't both spend it). Returns `remaining` = how many recovery codes
   * are left when one was spent, or null when TOTP matched (so callers can flag "running low"). It writes no audit row itself
   * (the caller may be inside a transaction that can still roll back): see auditFactor. `db` is the Prisma client or the
   * transaction the caller applies its mutation in, so the factor claim and that mutation commit - or vanish - together.
   */
  private async verifyTwoFactorCode(
    user: { id: string; twoFaSecret: string | null; twoFaEnrollVersion: number },
    code: string,
    db: Pick<Prisma.TransactionClient, "user" | "twoFactorRecoveryCode"> = this.prisma,
  ): Promise<{ ok: boolean; remaining: number | null; replay?: boolean }> {
    const version = user.twoFaEnrollVersion ?? 0;
    const step = this.totp.matchStep(code, this.crypto.decrypt(user.twoFaSecret as string));
    if (step !== null) {
      // Replay protection: a TOTP code is valid for ~90 s (window 1), so a code that was shoulder-surfed, phished or read
      // from a log could be used again. Accept a time-step only if it is newer than the last accepted one, claimed
      // atomically (the conditional updateMany) so two concurrent requests with the same code cannot both win.
      // The claim also pins the state it verified against (2FA enabled, the same secret, the same enrollment version): a
      // concurrent disable or re-enrollment invalidates it instead of being overwritten.
      const claimed = await db.user.updateMany({
        where: {
          id: user.id,
          twoFaEnabled: true,
          twoFaSecret: user.twoFaSecret,
          twoFaEnrollVersion: version,
          OR: [{ twoFaLastStep: null }, { twoFaLastStep: { lt: step } }],
        },
        data: { twoFaLastStep: step },
      });
      if (claimed.count === 1) return { ok: true, remaining: null };
      // A TOTP-shaped code is never a recovery code: a replayed (or older-step) code is simply refused.
      return { ok: false, remaining: null, replay: true };
    }
    // A code's MAC was written under whichever key was current at the time; during a key rotation the previous
    // key's MAC must still match (the plaintext is gone, so a rotation cannot rewrite it) → match any candidate.
    // Scoped to the enrollment: a code that belongs to an earlier enrollment is not a factor of this one.
    const consumed = await db.twoFactorRecoveryCode.updateMany({
      where: { userId: user.id, enrollmentVersion: version, codeHash: { in: this.crypto.hmacCandidates(recoveryHashInput(user.id, code)) }, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (consumed.count !== 1) return { ok: false, remaining: null };
    const remaining = await db.twoFactorRecoveryCode.count({ where: { userId: user.id, enrollmentVersion: version, usedAt: null } });
    return { ok: true, remaining };
  }

  /** The audit rows a factor check owes (after the transaction that held it has committed). */
  private async auditFactor(userId: string, r: { ok: boolean; remaining: number | null; replay?: boolean }): Promise<void> {
    if (r.replay) await this.audit.log({ actor: userId, action: "auth.2fa.replay_rejected" });
    else if (r.ok && r.remaining !== null) await this.audit.log({ actor: userId, action: "auth.2fa.recovery_used", meta: { remaining: r.remaining } });
  }

  /**
   * Run a sudo mutation (disable / recovery-code regeneration) IN ONE TRANSACTION with the factor claim that authorises it:
   * the user row is locked FOR UPDATE (so concurrent replacements serialise on it), the enrollment the caller verified
   * against must still be the live one (enabled, same secret, same version), the factor is claimed, and only then is the
   * mutation applied. A request that verified against an enrollment that has since been disabled or replaced fails here
   * and changes nothing.
   */
  private async withFactor<T>(
    user: { id: string; twoFaSecret: string | null; twoFaEnrollVersion: number },
    code: string,
    apply: (tx: Prisma.TransactionClient, version: number) => Promise<T>,
  ): Promise<T> {
    const version = user.twoFaEnrollVersion ?? 0;
    let factor: { ok: boolean; remaining: number | null; replay?: boolean } = { ok: false, remaining: null };
    try {
      const out = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
        const cur = await tx.user.findUnique({ where: { id: user.id }, select: { twoFaEnabled: true, twoFaSecret: true, twoFaEnrollVersion: true } });
        if (!cur || !cur.twoFaEnabled || cur.twoFaSecret !== user.twoFaSecret || cur.twoFaEnrollVersion !== version) {
          throw new ConflictException("the 2FA setup changed while this request was running - try again");
        }
        factor = await this.verifyTwoFactorCode(user, code, tx);
        if (!factor.ok) throw new UnauthorizedException("invalid 2FA code");
        return apply(tx, version);
      });
      await this.auditFactor(user.id, factor);
      return out;
    } catch (e) {
      await this.auditFactor(user.id, factor); // a replay is audited even though the request fails
      throw e;
    }
  }

  /** Sudo re-auth before a new way into the account is added: the password, and a 2FA code (TOTP or recovery) when 2FA is on. */
  async confirmIdentity(userId: string, password: string, code?: string): Promise<{ email: string; name: string | null }> {
    const user = await this.requireUser(userId);
    if (!(await argon2.verify(user.password, password))) throw new UnauthorizedException("password is incorrect");
    if (user.twoFaEnabled) {
      if (!code) throw new UnauthorizedException("a 2FA code is required");
      const factor = await this.verifyTwoFactorCode(user, code);
      await this.auditFactor(userId, factor);
      if (!factor.ok) throw new UnauthorizedException("invalid 2FA code");
    }
    return { email: user.email, name: user.name };
  }

  /**
   * Disable 2FA. Sudo re-auth: current password AND a valid 2FA code (TOTP or a recovery code).
   * Wipes the secret, flips twoFaEnabled off, and deletes every recovery code. So a lost
   * authenticator never becomes a permanent lockout: log in via a recovery code, then disable.
   */
  async disable2FA(userId: string, password: string, code: string): Promise<void> {
    const user = await this.requireUser(userId);
    if (!(await argon2.verify(user.password, password))) {
      throw new UnauthorizedException("password is incorrect");
    }
    if (!user.twoFaEnabled) throw new BadRequestException("2FA is not enabled");
    await this.withFactor(user, code, async (tx, version) => {
      const off = await tx.user.updateMany({
        where: { id: userId, twoFaEnabled: true, twoFaSecret: user.twoFaSecret, twoFaEnrollVersion: version },
        data: { twoFaEnabled: false, twoFaSecret: null, twoFaEnabledAt: null, twoFaLastStep: null },
      });
      if (off.count !== 1) throw new ConflictException("the 2FA setup changed while this request was running - try again");
      await tx.twoFactorRecoveryCode.deleteMany({ where: { userId } });
    });
    await this.audit.log({ actor: userId, action: "auth.2fa.disabled" });
  }

  /** Replace all recovery codes with 10 fresh ones (returned in plaintext ONCE). Same
   *  password + code sudo re-auth as disable. */
  async regenerateRecoveryCodes(userId: string, password: string, code: string): Promise<{ recoveryCodes: string[] }> {
    const user = await this.requireUser(userId);
    if (!(await argon2.verify(user.password, password))) {
      throw new UnauthorizedException("password is incorrect");
    }
    if (!user.twoFaEnabled) throw new BadRequestException("2FA is not enabled");
    const recoveryCodes = generateRecoveryCodes(10);
    await this.withFactor(user, code, async (tx, version) => {
      // replacement is serialised on the user row (locked by withFactor) and scoped to the verified enrollment
      await tx.twoFactorRecoveryCode.deleteMany({ where: { userId } });
      await tx.twoFactorRecoveryCode.createMany({
        data: recoveryCodes.map((c) => ({ userId, enrollmentVersion: version, codeHash: this.crypto.hmac(recoveryHashInput(userId, c)) })),
      });
    });
    await this.audit.log({ actor: userId, action: "auth.2fa.recovery_regenerated" });
    return { recoveryCodes };
  }

  /** How many unused recovery codes remain (drives the "N remaining" UI). */
  async recoveryCodesStatus(userId: string): Promise<{ remaining: number }> {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { twoFaEnrollVersion: true } });
    const remaining = await this.prisma.twoFactorRecoveryCode.count({ where: { userId, enrollmentVersion: u?.twoFaEnrollVersion ?? 0, usedAt: null } });
    return { remaining };
  }

  async me(userId: string): Promise<PublicUser> {
    return this.toPublicUser(await this.requireUser(userId), await this.hubTimezone());
  }

  /**
   * Update the current user's display name and/or email. An EMAIL CHANGE is DEFERRED: we don't
   * write the new address, we email it a confirmation link — the old (verified) address stays in
   * control until the new owner clicks it. This blocks a typo'd address from locking the account and
   * a briefly-hijacked session from silently swapping the email. name/uiMode apply immediately.
   */
  async updateProfile(
    userId: string,
    input: { name?: string; email?: string; uiMode?: "fleet" | "home"; timezone?: string | null; currentPassword?: string },
  ): Promise<PublicUser> {
    const user = await this.requireUser(userId);
    let emailChangeTarget: string | null = null;
    if (input.email && input.email !== user.email) {
      // Sudo re-auth: an email change is a takeover vector (→ password reset to the new address), so
      // require the current password — mirrors changePassword. A stolen session alone can't do it.
      if (!input.currentPassword || !(await argon2.verify(user.password, input.currentPassword))) {
        throw new UnauthorizedException("current password is required to change your email");
      }
      if (await this.emailTaken(input.email, userId)) throw new ConflictException("email already in use");
      emailChangeTarget = input.email; // deferred — verified into user.email only on confirm
    }
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.uiMode !== undefined ? { uiMode: input.uiMode } : {}),
        ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
      },
    });
    await this.audit.log({ actor: userId, action: "auth.profile.update" });
    if (emailChangeTarget) {
      await this.sendEmailVerification(userId, emailChangeTarget, updated.name).catch(() => undefined);
      // Security notice to the CURRENT (old) address so a change is never silent to the real owner.
      void this.mail.send(user.email, emailChangeNoticeEmail({ name: updated.name, newEmail: emailChangeTarget })).catch(() => undefined);
    }
    return this.toPublicUser(updated, await this.hubTimezone());
  }

  /** Change the current user's password (verifies the current one first). Returns a FRESH token
   *  pair for the calling device: every existing session is revoked first (the "someone had my
   *  password" recovery — other devices must re-authenticate), then this device is re-issued so
   *  the user who just changed their own password isn't bounced to the login screen. */
  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<TokenPair> {
    const user = await this.requireUser(userId);
    if (!(await argon2.verify(user.password, currentPassword))) {
      throw new UnauthorizedException("current password is incorrect");
    }
    const passwordHash = await argon2.hash(newPassword, { type: argon2.argon2id });
    await this.prisma.user.update({ where: { id: userId }, data: { password: passwordHash } });
    await this.audit.log({ actor: userId, action: "auth.password.change" });
    await this.logoutAll(userId);
    return this.issueTokens(userId);
  }

  // ---- password reset (forgot / reset via emailed single-use token) --------

  /**
   * Start a password reset. ENUMERATION-SAFE: always resolves (the controller returns a fixed 200)
   * whether or not the email exists. If it does: invalidate any prior reset tokens, mint a 32-byte
   * token (only its sha256 hash is stored), and email the reset link. FAIL-SOFT: if the mailer is
   * unconfigured or the send fails, the token is dropped into the audit log so a self-host operator
   * can still recover — and the endpoint still returns 200.
   */
  async requestPasswordReset(email: string): Promise<void> {
    // Rate key is normalized (case/space-insensitive bucket); the LOOKUP uses the raw email so it
    // matches how register stores and login reads it (both case-sensitive) — otherwise a mixed-case
    // account would silently never get a link.
    const rateKey = email.trim().toLowerCase();
    // Per-email rate limit (uniform for existing/non-existing emails so 429 can't reveal existence).
    if ((await this.redis.incr(`rate:forgot:${rateKey}`, PASSWORD_RESET_RATE_WINDOW)) > PASSWORD_RESET_RATE_MAX) {
      throw new HttpException("too many reset requests — try again later", HttpStatus.TOO_MANY_REQUESTS);
    }
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) return; // silent — no enumeration

    // Only one live reset token per user: burn any prior unused ones.
    await this.prisma.verificationToken.updateMany({
      where: { userId: user.id, purpose: VerificationPurpose.PASSWORD_RESET, usedAt: null },
      data: { usedAt: new Date() },
    });
    const raw = randomBytes(32).toString("base64url");
    await this.prisma.verificationToken.create({
      data: {
        userId: user.id,
        purpose: VerificationPurpose.PASSWORD_RESET,
        tokenHash: hashToken(raw),
        email: user.email,
        expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS),
      },
    });
    const resetUrl = `${webBaseUrl(this.config)}/reset-password?token=${raw}`;
    // Fire-and-forget the email: never await the SMTP round-trip in the request path, so response
    // latency doesn't depend on whether the account exists (closes the enumeration TIMING oracle).
    // The token is already persisted, so the link works whenever dispatch completes. Fail-soft: an
    // unconfigured/failed mailer logs the link to the SERVER CONSOLE (operator-only) so a self-host
    // operator can deliver it out of band. The link (which embeds the raw token) is NEVER written to
    // the audit log — the audit API is reachable by read-scoped PATs/team admins and must not leak it.
    const onSend = (sent: boolean) => {
      if (!sent) this.logger.warn(`password reset for ${user.email}: mail not delivered — link: ${resetUrl}`);
      return this.audit.log({ actor: user.id, action: "auth.password.forgot", meta: { delivered: sent } });
    };
    void this.mail
      .send(user.email, resetPasswordEmail({ name: user.name, resetUrl }))
      .then(onSend)
      .catch(() => onSend(false));
  }

  /**
   * Complete a password reset with the emailed token (the token IS the authorization — no current
   * password needed). Single-use via an atomic consume; on success the new password is written and
   * EVERY session is revoked (logoutAll) so a stolen live session can't survive the reset.
   */
  async resetPassword(token: string, newPassword: string): Promise<void> {
    const vt = await this.prisma.verificationToken.findUnique({ where: { tokenHash: hashToken(token) } });
    if (
      !vt ||
      vt.purpose !== VerificationPurpose.PASSWORD_RESET ||
      vt.usedAt ||
      vt.expiresAt.getTime() < Date.now()
    ) {
      throw new BadRequestException("invalid or expired reset link");
    }
    // Atomic single-use consume — a concurrent reset can't spend the same token twice.
    const consumed = await this.prisma.verificationToken.updateMany({
      where: { id: vt.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (consumed.count !== 1) throw new BadRequestException("invalid or expired reset link");

    const passwordHash = await argon2.hash(newPassword, { type: argon2.argon2id });
    // A reset is how an account is taken back: a passkey somebody else added, or is about to, must not outlive it. The owner adds theirs again.
    await this.redis.del(passkeyAddKey(vt.userId));
    const { count: passkeys } = await this.prisma.passkey.deleteMany({ where: { userId: vt.userId } });
    await this.prisma.user.update({ where: { id: vt.userId }, data: { password: passwordHash } });
    await this.logoutAll(vt.userId); // revoke every session — the user re-logs in with the new password
    await this.audit.log({ actor: vt.userId, action: "auth.password.reset", ...(passkeys ? { meta: { passkeysRemoved: passkeys } } : {}) });
  }

  // ---- email verification (register confirm + deferred email change) --------

  /**
   * Mint + email a single-use EMAIL_VERIFY token for `targetEmail`. Mirrors requestPasswordReset:
   * only one live token per user (prior unused ones burned), only the sha256 hash is stored, and the
   * send is FIRE-AND-FORGET + FAIL-SOFT (an unconfigured/failed mailer records the link in the audit
   * log). `targetEmail` may differ from user.email during a deferred email change.
   */
  private async sendEmailVerification(userId: string, targetEmail: string, name: string | null): Promise<void> {
    await this.prisma.verificationToken.updateMany({
      where: { userId, purpose: VerificationPurpose.EMAIL_VERIFY, usedAt: null },
      data: { usedAt: new Date() },
    });
    const raw = randomBytes(32).toString("base64url");
    await this.prisma.verificationToken.create({
      data: {
        userId,
        purpose: VerificationPurpose.EMAIL_VERIFY,
        tokenHash: hashToken(raw),
        email: targetEmail,
        expiresAt: new Date(Date.now() + EMAIL_VERIFY_TTL_MS),
      },
    });
    const verifyUrl = `${webBaseUrl(this.config)}/verify-email?token=${raw}`;
    // Fail-soft like the reset flow: an unconfigured/failed mailer logs the link to the SERVER CONSOLE
    // (operator-only), never to the audit log (reachable by read-scoped PATs — must not leak the token).
    const onSend = (sent: boolean) => {
      if (!sent) this.logger.warn(`email verification for ${targetEmail}: mail not delivered — link: ${verifyUrl}`);
      return this.audit.log({ actor: userId, action: "auth.email.verify.sent", meta: { delivered: sent } });
    };
    void this.mail
      .send(targetEmail, verifyEmailTemplate({ name, verifyUrl }))
      .then(onSend)
      .catch(() => onSend(false));
  }

  /**
   * Confirm an emailed EMAIL_VERIFY token. Single-use via an atomic consume. Applies the token's
   * target email (a no-op for a registration confirm, the new address for an email change) and marks
   * the account verified. No logoutAll: unlike a password reset, the credential is unchanged.
   */
  async verifyEmail(token: string): Promise<void> {
    const vt = await this.prisma.verificationToken.findUnique({ where: { tokenHash: hashToken(token) } });
    if (
      !vt ||
      vt.purpose !== VerificationPurpose.EMAIL_VERIFY ||
      vt.usedAt ||
      vt.expiresAt.getTime() < Date.now()
    ) {
      throw new BadRequestException("invalid or expired verification link");
    }
    const user = await this.prisma.user.findUnique({ where: { id: vt.userId } });
    if (!user) throw new BadRequestException("invalid or expired verification link");
    // For an email change, make sure the target wasn't claimed since the token was minted.
    if (vt.email !== user.email) {
      if (await this.emailTaken(vt.email, vt.userId)) throw new BadRequestException("email already in use");
    }
    // Atomic single-use consume — a concurrent verify can't spend the same token twice.
    const consumed = await this.prisma.verificationToken.updateMany({
      where: { id: vt.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (consumed.count !== 1) throw new BadRequestException("invalid or expired verification link");
    try {
      await this.prisma.user.update({
        where: { id: vt.userId },
        data: { email: vt.email, emailVerified: true, emailVerifiedAt: new Date() },
      });
    } catch {
      // Unique-constraint race on the target email (claimed between the check and the write).
      throw new BadRequestException("email already in use");
    }
    await this.audit.log({ actor: vt.userId, action: "auth.email.verified" });
  }

  /** Re-send the verification email for the current user (no-op if already verified). */
  async resendVerification(userId: string): Promise<void> {
    const user = await this.requireUser(userId);
    if (user.emailVerified) return;
    await this.sendEmailVerification(userId, user.email, user.name);
  }

  private async requireUser(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new UnauthorizedException("user not found");
    }
    return user;
  }

  /** The hub-wide default display zone (InstanceSettings.defaultTimezone), or null when none was chosen. */
  private async hubTimezone(): Promise<string | null> {
    return (await this.instanceSettings.get())?.defaultTimezone ?? null;
  }

  private toPublicUser(
    user: {
      id: string;
      email: string;
      name: string | null;
      twoFaEnabled: boolean;
      emailVerified: boolean;
      uiMode: string;
      isInstanceOwner: boolean;
      timezone?: string | null;
    },
    hubTimezone: string | null,
  ): PublicUser {
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      twoFaEnabled: user.twoFaEnabled,
      emailVerified: user.emailVerified,
      uiMode: user.uiMode,
      isInstanceOwner: user.isInstanceOwner,
      timezone: user.timezone ?? null,
      effectiveTimezone: user.timezone ?? hubTimezone ?? "UTC",
      hubTimezone: hubTimezone ?? "UTC",
    };
  }
}
