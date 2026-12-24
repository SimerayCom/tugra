import { z } from "zod";
import { TimezoneSchema } from "../../common/timezone-schema";

export const RegisterSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, "password must be at least 8 chars"),
  name: z.string().min(1).optional(),
  // First-run owner-claim code, required only on a fresh instance installed with SETUP_CODE set (the
  // welcome form shows the field iff GET /instance/status reports setupCodeRequired). Ignored otherwise.
  setupCode: z.string().min(1).optional(),
  // The browser's IANA zone. On the very first registration it becomes the hub's default time zone (if none is set yet).
  timezone: TimezoneSchema.optional(),
});
export type RegisterInput = z.infer<typeof RegisterSchema>;

export const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  totp: z.string().optional(),
});
export type LoginInput = z.infer<typeof LoginSchema>;

export const RefreshSchema = z.object({
  // Optional: browser sessions carry the refresh token in the httpOnly `tg_refresh` cookie instead
  // of the body. Body clients (PAT/CLI/e2e) still send it here. The controller reads cookie-or-body.
  refreshToken: z.string().min(1).optional(),
});
export type RefreshInput = z.infer<typeof RefreshSchema>;

export const Enable2faSchema = z.object({
  token: z.string().min(6),
});
export type Enable2faInput = z.infer<typeof Enable2faSchema>;

// Sudo re-auth for sensitive 2FA mutations: current password + a 2FA code (TOTP 6-digit or a
// recovery code like XXXX-XXXX). min(6) admits both.
export const TwoFaSudoSchema = z.object({
  password: z.string().min(1),
  code: z.string().min(6),
});
export type TwoFaSudoInput = z.infer<typeof TwoFaSudoSchema>;

// Passkeys (WebAuthn). Binary fields travel as unpadded base64url, as PublicKeyCredential.toJSON() writes them.
const b64url = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/, "must be base64url");
const passkeyName = z.string().trim().min(1).max(60).regex(/^[^\u0000-\u001f\u007f]*$/, "must not have control characters");

export const PasskeyBeginSchema = z.object({ password: z.string().min(1), code: z.string().min(6).optional() });
export type PasskeyBeginInput = z.infer<typeof PasskeyBeginSchema>;

export const PasskeyAddSchema = z.object({ name: passkeyName, clientDataJSON: b64url(4096), attestationObject: b64url(32768) });
export type PasskeyAddInput = z.infer<typeof PasskeyAddSchema>;

export const PasskeyRenameSchema = z.object({ name: passkeyName });
export type PasskeyRenameInput = z.infer<typeof PasskeyRenameSchema>;

export const PasskeyLoginSchema = z.object({
  id: b64url(1400),
  clientDataJSON: b64url(4096),
  authenticatorData: b64url(4096),
  signature: b64url(2048),
  userHandle: b64url(128),
});
export type PasskeyLoginInput = z.infer<typeof PasskeyLoginSchema>;

export interface PasskeyView {
  id: string;
  name: string;
  /** The panel host it works on. */
  host: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export const UpdateProfileSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    email: z.string().email().optional(),
    uiMode: z.enum(["fleet", "home"]).optional(),
    // The user's own display zone (IANA); null clears it so the hub default applies again.
    timezone: TimezoneSchema.nullable().optional(),
    // Required only when changing the email — sudo re-auth so a stolen session can't swap the address.
    currentPassword: z.string().optional(),
  })
  .refine(
    (v) => v.name !== undefined || v.email !== undefined || v.uiMode !== undefined || v.timezone !== undefined,
    "nothing to update",
  );
export type UpdateProfileInput = z.infer<typeof UpdateProfileSchema>;

export const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8, "password must be at least 8 chars"),
});
export type ChangePasswordInput = z.infer<typeof ChangePasswordSchema>;

export const ForgotPasswordSchema = z.object({ email: z.string().email() });
export type ForgotPasswordInput = z.infer<typeof ForgotPasswordSchema>;

export const ResetPasswordSchema = z.object({
  token: z.string().min(1),
  newPassword: z.string().min(8, "password must be at least 8 chars"),
});
export type ResetPasswordInput = z.infer<typeof ResetPasswordSchema>;

export const VerifyEmailSchema = z.object({
  token: z.string().min(1),
});
export type VerifyEmailInput = z.infer<typeof VerifyEmailSchema>;
