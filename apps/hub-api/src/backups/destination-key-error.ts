import { UnprocessableEntityException } from "@nestjs/common";

export type DestinationKeyErrorCode = "destination_key_missing" | "destination_key_unavailable" | "backup_key_missing" | "sftp_not_supported";

/**
 * A backup destination's key (or the secrets key that protects it) cannot be used, so the operation FAILS CLOSED.
 * It is a 422 so the reason reaches the caller (a plain Error would be flattened to a generic 500 by the API
 * exception filter); the message never contains key material. Pure helpers (resolver, script builders) throw it
 * directly, so every service boundary above them maps it without translation.
 */
export class DestinationKeyError extends UnprocessableEntityException {
  constructor(code: DestinationKeyErrorCode, message: string) {
    super({ statusCode: 422, code, message });
  }
}

/** A feature that does not work with an SFTP destination refuses it, before any work, with the reason. */
export function sftpNotSupported(what: string): DestinationKeyError {
  return new DestinationKeyError("sftp_not_supported", `${what} cannot use an SFTP backup destination; choose an S3 or local one`);
}
