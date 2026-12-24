/**
 * Backup destination model + helpers. A destination is where dumps are stored:
 * LOCAL (the server's own disk), S3 (any S3-compatible: AWS, Cloudflare R2,
 * MinIO) or SFTP (a directory on an SSH server). Credentials live encrypted in the DB and are decrypted into a
 * DestinationSpec only at the moment a backup/restore command is built.
 */

export type DestType = "LOCAL" | "S3" | "SFTP";

export interface S3Config {
  bucket: string;
  region: string;
  endpoint: string; // host or full URL of the S3 endpoint
  accessKey: string;
  secretKey: string;
  prefix: string; // optional path prefix inside the bucket
}

export interface SftpConfig {
  host: string;
  port: number;
  username: string;
  /** Exactly one of password / privateKey is set; the other is "". */
  password: string;
  privateKey: string;
  path: string; // directory of the backups, relative to the login directory or absolute
  hostKey: string; // the server's host key SHA256 fingerprint, base64 without padding
}

export interface EncryptionConfig {
  enabled: boolean;
  key: string; // passphrase for gpg symmetric AES-256
}

export interface DestinationSpec {
  type: DestType;
  s3?: S3Config;
  sftp?: SftpConfig;
  encryption: EncryptionConfig;
}

export const LOCAL_DEST: DestinationSpec = {
  type: "LOCAL",
  encryption: { enabled: false, key: "" },
};

/** Whether a destination of this stored type keeps the backups off the server that made them. */
export function isOffServerType(type: string | null | undefined): boolean {
  return type === "S3" || type === "SFTP";
}

/** Every secret a destination puts into a script, for the output scrubber. */
export function destinationSecrets(dest: DestinationSpec): (string | undefined)[] {
  const key = dest.sftp?.privateKey;
  return [
    dest.s3?.accessKey,
    dest.s3?.secretKey,
    dest.sftp?.password,
    // the key's lines one by one: a tool that echoes it would not echo it as one string
    ...(key ? key.split(/\r?\n/).filter((l) => l.length >= 16 && !l.startsWith("-----")) : []),
    dest.encryption?.key,
  ];
}

/** Single-quote a value for safe interpolation into an `sh -c` command string. Exported so the object-migration
 *  script builders share this ONE quoting routine (never a copy). */
export function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

/** mc alias used transiently inside a single command (creds via MC_HOST_ env). */
export const MC_ALIAS = "tdest";

// The MinIO client (mc) is downloaded on-agent for S3 backup/restore. Pin a specific release + verify its
// sha256 (supply-chain integrity — the old install curl'd the mutable "latest" with no check), and detect
// the host arch so arm64 servers get the right binary (the old install was amd64-only → broken on arm64).
// Source: GitHub Releases — MinIO discontinued the free dl.min.io binary mirror (it now returns 410 Gone),
// which silently broke every S3 backup. The GitHub asset is byte-identical (same sha256).
// The SAME pinned release is also vendored into the agent image (deploy/Dockerfile.agent, a separate unmodified
// binary = mere aggregation; see NOTICE) so object migration can run mc in a helper container of the agent's own
// image. MC_INSTALL below still works unchanged: `command -v mc` now short-circuits on an image that ships it, and it
// stays the fallback for an agent run outside the image. dockerfile-agent-mc.spec.ts keeps the Dockerfile pins equal
// to the constants here.
// To bump: pick a RELEASE from github.com/minio/mc/releases, and copy the matching `.sha256sum` for
// linux-amd64 + linux-arm64 into the constants below.
export const MC_VERSION = "RELEASE.2025-08-13T08-35-41Z";
/** Upstream (archived repository) and this repository's byte-identical mirror of the same release; the sha256 pins decide. */
export const MC_SOURCES = [`https://github.com/minio/mc/releases/download/${MC_VERSION}`, `https://github.com/SimerayCom/tugra/releases/download/mc-${MC_VERSION}`] as const;
export const MC_SHA256: Record<string, string> = {
  amd64: "01f866e9c5f9b87c2b09116fa5d7c06695b106242d829a8bb32990c00312e891",
  arm64: "14c8c9616cfce4636add161304353244e8de383b2e2752c0e9dad01d4c27c12c",
};

/**
 * Install mc if absent: detect the arch, download the PINNED versioned binary for it, verify its sha256,
 * and only then make it executable (a mismatch/foreign-arch/download-failure removes the file and aborts —
 * an unverified `mc` is never run). Reused by all S3 backup/restore/export scripts (agent `sh -c`).
 */
export const MC_INSTALL = [
  "command -v mc >/dev/null 2>&1 || {",
  "  _a=$(uname -m);",
  "  case \"$_a\" in",
  `    x86_64|amd64) _p=amd64; _s=${MC_SHA256.amd64};;`,
  `    aarch64|arm64) _p=arm64; _s=${MC_SHA256.arm64};;`,
  '    *) echo "tugra: unsupported arch $_a for mc" >&2; exit 1;;',
  "  esac;",
  "  _ok=0;",
  `  for _u in ${MC_SOURCES.map((u) => `"${u}"`).join(" ")}; do`,
  `    curl -fsSL "$_u/mc.linux-$_p.${MC_VERSION}" -o /usr/local/bin/mc && echo "$_s  /usr/local/bin/mc" | sha256sum -c - >/dev/null 2>&1 && { _ok=1; break; };`,
  "    rm -f /usr/local/bin/mc;",
  "  done;",
  '  [ "$_ok" = 1 ] && chmod +x /usr/local/bin/mc ||',
  '  { echo "tugra: mc download/verify failed" >&2; rm -f /usr/local/bin/mc; exit 1; };',
  "}",
].join("\n");

/** Normalize an endpoint to a scheme + host URL mc/MC_HOST understands. */
export function endpointUrl(s3: S3Config): string {
  const ep = s3.endpoint.trim();
  if (/^https?:\/\//i.test(ep)) return ep.replace(/\/+$/, "");
  return `https://${ep.replace(/\/+$/, "")}`;
}

/** MC_HOST_<alias> env carrying creds, so nothing is written to mc's config dir. The whole value is
 *  shell-quoted — encodeURIComponent leaves ' ! ~ * ( ) raw, which would otherwise break/inject the
 *  command line when the creds contain one (this env prefix is spliced into an `sh -c` string). */
export function mcHostEnv(s3: S3Config): string {
  const raw = mcHostEnvFor(MC_ALIAS, s3);
  const eq = raw.indexOf("=");
  return `${raw.slice(0, eq + 1)}${shq(raw.slice(eq + 1))}`;
}

/** The RAW `MC_HOST_<alias>=<url>` pair (creds URL-encoded into the userinfo), NOT shell-quoted: the caller quotes the
 *  value (see {@link shq}). Shared by the backup scripts (alias `tdest`, via {@link mcHostEnv}) and the object-migration
 *  scripts (aliases `src` / `dst`). */
export function mcHostEnvFor(alias: string, s3: { endpoint: string; accessKey: string; secretKey: string }): string {
  const url = new URL(endpointUrl(s3 as S3Config));
  url.username = encodeURIComponent(s3.accessKey);
  url.password = encodeURIComponent(s3.secretKey);
  return `MC_HOST_${alias}=${url.toString()}`;
}

/** Like {@link endpointUrl} but with NO implicit `https://` fallback: the endpoint must already carry a scheme (the object
 *  migration DTO guarantees it). Throws otherwise, so a malformed value can never silently become https. */
export function endpointUrlStrict(endpoint: string): string {
  const ep = endpoint.trim();
  if (!/^https?:\/\//i.test(ep)) throw new Error("endpoint must start with http:// or https://");
  return ep.replace(/\/+$/, "");
}

/** The object key (path) inside the bucket for a given db + filename. */
export function objectKey(s3: S3Config, dbId: string, filename: string): string {
  const prefix = (s3.prefix || "").replace(/^\/+|\/+$/g, "");
  return [prefix, dbId, filename].filter(Boolean).join("/");
}

/** Full mc target: alias/bucket/key. */
export function mcTarget(s3: S3Config, dbId: string, filename: string): string {
  return `${MC_ALIAS}/${s3.bucket}/${objectKey(s3, dbId, filename)}`;
}

/** Extract the presigned download URL (the `share` field) from `mc share download --json` output. */
export function parseShareUrl(output: string): string | null {
  for (const line of output.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const j = JSON.parse(t) as { share?: unknown };
      if (typeof j.share === "string" && /^https?:\/\//i.test(j.share)) return j.share;
    } catch {
      /* not a JSON line — keep scanning */
    }
  }
  return null;
}
