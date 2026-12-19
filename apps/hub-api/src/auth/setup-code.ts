/**
 * Whether the setup code is past SETUP_CODE_NOT_AFTER. Unset = never. A value that cannot be read as a time fails closed (expired): the
 * gate guards the owner account, so a typo must not quietly lift the limit.
 */
export function setupCodeExpired(notAfter: string | undefined, now: number): boolean {
  if (!notAfter) return false;
  const t = Date.parse(notAfter);
  return !Number.isFinite(t) || now > t;
}
