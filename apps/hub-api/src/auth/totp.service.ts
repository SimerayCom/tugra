import { Injectable } from "@nestjs/common";
import { authenticator } from "otplib";
import * as QRCode from "qrcode";

const ISSUER = "Tugra";
// Accept the adjacent 30s steps (±1) to tolerate clock skew between the hub and the app.
const totp = authenticator.clone({ window: 1 });

@Injectable()
export class TotpService {
  generateSecret(): string {
    return totp.generateSecret();
  }

  keyUri(accountName: string, secret: string): string {
    return totp.keyuri(accountName, ISSUER, secret);
  }

  async qrDataUrl(otpauthUri: string): Promise<string> {
    return QRCode.toDataURL(otpauthUri);
  }

  /**
   * The ASCII-digit code the user typed, or null. Authenticator apps show "123 456", so ASCII whitespace is dropped;
   * after that the code must be exactly `digits` characters 0-9. Full-width / Arabic-Indic / any other Unicode digit is
   * refused outright (never normalized): one canonical spelling per code keeps rate limits, audit and replay keys exact.
   */
  normalizeCode(token: unknown): string | null {
    if (typeof token !== "string") return null;
    const t = token.replace(/[ \t]/g, "");
    return new RegExp(`^[0-9]{${totp.allOptions().digits ?? 6}}$`).test(t) ? t : null;
  }

  /**
   * The TOTP time-step (30 s counter) the code belongs to, or null when it is not valid for `secret`. With window 1 the
   * previous, current and next step are accepted. The caller must reject a step <= the last accepted one (replay);
   * see AuthService.verifyTwoFactorCode.
   *
   * ONE clock reading drives both the check and the counter: otplib samples Date.now() inside checkDelta, and a second
   * sample for the counter could land on the other side of a 30 s boundary, giving one code two different counters
   * across two requests (and so two monotonic claims). The epoch is pinned in the verifier options instead.
   */
  matchStep(token: string, secret: string, now: number = Date.now()): number | null {
    const code = this.normalizeCode(token);
    if (code === null) return null;
    try {
      const pinned = totp.clone({ epoch: now });
      const delta = pinned.checkDelta(code, secret);
      if (delta === null || delta === undefined) return null;
      const stepSec = pinned.allOptions().step ?? 30;
      return Math.floor(now / 1000 / stepSec) + delta;
    } catch {
      return null;
    }
  }

  /** Stateless validity only (no replay protection): prefer matchStep + a stored last step for any login decision. */
  verify(token: string, secret: string): boolean {
    return this.matchStep(token, secret) !== null;
  }
}
