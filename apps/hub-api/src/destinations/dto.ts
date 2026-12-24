import { isIP } from "node:net";
import { z } from "zod";
import { isLoopbackHost } from "../log-drains/log-drain-address";

// `mc` (backup, restore, the connection test) runs in the agent's container: 127.0.0.1 / localhost there is the agent itself, so a
// MinIO on the same server answers nobody. It is refused here, with the reason, instead of failing every scheduled backup.
function endpointIsLoopback(endpoint: string): boolean {
  try {
    return isLoopbackHost(new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`).hostname);
  } catch {
    return false;
  }
}
export const LOOPBACK_ENDPOINT_MESSAGE = "localhost means the agent container, not the server: use the server's own address (LAN or public IP) or a hostname";

// Bucket + prefix are spliced (unquoted) into the `mc` object target the agent runs via sh -c, so
// constrain them to S3-safe characters — no shell metacharacters — as defence-in-depth against
// command injection at the source (the mc scripts also escape at the point of use).
const bucketRe = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const prefixRe = /^[a-zA-Z0-9._/-]*$/;

// ── SFTP fields. Every value is quoted where the script uses it; these keep out what has no meaning there (a scheme, a `..`, a newline).
const hostnameRe = /^[A-Za-z0-9_]([A-Za-z0-9_.-]*[A-Za-z0-9_.])?$/;
const sftpHost = z
  .string()
  .trim()
  .max(253)
  .transform((h) => h.replace(/^\[(.*)\]$/, "$1"))
  .refine((h) => (h.includes(":") ? isIP(h) === 6 && !h.includes("%") : hostnameRe.test(h)), "host must be a hostname or IP address, without a scheme or port")
  .refine((h) => !isLoopbackHost(h), LOOPBACK_ENDPOINT_MESSAGE);
const sftpPort = z.number().int().min(1).max(65535);
const sftpUsername = z.string().min(1).max(128).regex(/^[^:\x00-\x1f\x7f]+$/, "username cannot contain ':' or control characters");
const sftpPassword = z.string().min(1).max(1024).regex(/^[^\x00\r\n]+$/, "password cannot contain a line break");
const sftpPath = z
  .string()
  .min(1)
  .max(400)
  .regex(/^[A-Za-z0-9._/-]+$/, "directory may hold letters, digits, '.', '_', '-' and '/'")
  .refine((p) => !p.split("/").includes(".."), "directory cannot contain '..'");

/** Is this an unencrypted PEM / OpenSSH private key? (The agent has nobody to type a passphrase.) */
function isPlainPrivateKey(pem: string): boolean {
  const m = /^\s*-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----\r?\n([\s\S]+?)\r?\n-----END \1-----\s*$/.exec(pem);
  if (!m || m[1].includes("ENCRYPTED") || /Proc-Type:.*ENCRYPTED/.test(m[2])) return false;
  if (m[1] !== "OPENSSH PRIVATE KEY") return true;
  // openssh-key-v1: the magic, then the cipher name as a length-prefixed string ("none" = not encrypted)
  const raw = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
  const at = "openssh-key-v1\0".length;
  return raw.length > at + 8 && raw.subarray(0, at).toString("latin1") === "openssh-key-v1\0" && raw.subarray(at + 4, at + 4 + raw.readUInt32BE(at)).toString("latin1") === "none";
}
const sftpPrivateKey = z.string().max(16_384).refine(isPlainPrivateKey, "private key must be an unencrypted OpenSSH or PEM private key");

/** The fingerprint as `ssh-keygen -lf` prints it (with or without the "SHA256:" prefix); stored without prefix and padding. */
const sftpHostKey = z
  .string()
  .trim()
  .transform((v) => v.replace(/^SHA256:/, "").replace(/=+$/, ""))
  .refine((v) => /^[A-Za-z0-9+/]{43}$/.test(v), "host key must be the server's SHA256 fingerprint");

export const SftpHostKeySchema = z.object({ teamId: z.string().min(1), host: sftpHost, port: sftpPort.default(22) });
export type SftpHostKeyInput = z.infer<typeof SftpHostKeySchema>;

export const CreateDestinationSchema = z
  .object({
    teamId: z.string().min(1),
    name: z.string().min(1),
    type: z.enum(["LOCAL", "S3", "SFTP"]).default("S3"),
    s3Bucket: z.string().min(1).max(63).regex(bucketRe, "invalid bucket name").optional(),
    s3Region: z.string().max(64).optional(),
    s3Endpoint: z.string().min(1).optional(),
    s3AccessKey: z.string().min(1).optional(),
    s3SecretKey: z.string().min(1).optional(),
    s3Prefix: z.string().max(200).regex(prefixRe, "invalid prefix").optional(),
    sftpHost: sftpHost.optional(),
    sftpPort: sftpPort.optional().describe("defaults to 22"),
    sftpUsername: sftpUsername.optional(),
    sftpPassword: sftpPassword.optional(),
    sftpPrivateKey: sftpPrivateKey.optional(),
    sftpPath: sftpPath.optional(),
    sftpHostKey: sftpHostKey.optional(),
    // Defaults to TRUE when omitted (applied in the service, not via .default(), so the inferred input type stays
    // optional for internal callers). Send false to opt out. Applies to every destination type.
    encryptionEnabled: z.boolean().optional().describe("defaults to true; send false to opt out"),
  })
  .refine((d) => (d.type === "S3" ? !!d.s3Bucket && !!d.s3Endpoint && !!d.s3AccessKey && !!d.s3SecretKey : true), {
    message: "S3 destinations require bucket, endpoint, accessKey and secretKey",
    path: ["type"],
  })
  .refine((d) => d.type !== "S3" || !d.s3Endpoint || !endpointIsLoopback(d.s3Endpoint), {
    message: LOOPBACK_ENDPOINT_MESSAGE,
    path: ["s3Endpoint"],
  })
  .refine((d) => d.type !== "SFTP" || (!!d.sftpHost && !!d.sftpUsername && !!d.sftpPath && !!d.sftpHostKey), {
    message: "SFTP destinations require host, username, directory and host key fingerprint",
    path: ["type"],
  })
  .refine((d) => d.type !== "SFTP" || !d.sftpPassword !== !d.sftpPrivateKey, {
    message: "give exactly one of password or private key",
    path: ["sftpPassword"],
  });
export type CreateDestinationInput = z.infer<typeof CreateDestinationSchema>;

// Edit an existing destination in place. DELIBERATELY limited to the fields that are SAFE to change after
// backups exist: the name, the region, and credential ROTATION (the stated parity need — rotating S3 keys
// without delete+recreate+re-point). The bucket, endpoint, prefix and encryption flag are NOT editable here:
// restore + retention-prune read the destination's CURRENT bucket/prefix/encryptionKey (backup-runner
// destinationSpecById), so changing them would orphan every existing backup (unrestorable + silently
// un-pruned) and disabling encryption would destroy the key those backups need. Those changes still mean a
// new destination. type/teamId are likewise fixed (a team change would move it out from under its databases).
// An omitted/blank s3AccessKey/s3SecretKey KEEPS the stored credential. At least one field must be present.
export const UpdateDestinationSchema = z
  .object({
    name: z.string().min(1).optional(),
    s3Region: z.string().max(64).nullable().optional(),
    s3AccessKey: z.string().min(1).optional(),
    s3SecretKey: z.string().min(1).optional(),
    // SFTP: rotate the credential (sending one replaces the other), or record the server's new host key. Server and directory are fixed.
    sftpPassword: sftpPassword.optional(),
    sftpPrivateKey: sftpPrivateKey.optional(),
    sftpHostKey: sftpHostKey.optional(),
  })
  .strict() // reject bucket/endpoint/prefix/encryption/type/teamId loudly — they are not editable (see above)
  .refine((d) => Object.values(d).some((v) => v !== undefined), { message: "provide at least one field to update" })
  .refine((d) => !d.sftpPassword || !d.sftpPrivateKey, { message: "give a password or a private key, not both", path: ["sftpPassword"] });
export type UpdateDestinationInput = z.infer<typeof UpdateDestinationSchema>;

// DELETE /backup-destinations/:id?discardBackups=true — confirms that deleting an encrypted destination (which
// destroys the key its existing backups need) is intended.
export const DeleteDestinationQuerySchema = z.object({
  discardBackups: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});
