import { composeProject } from "../deploy/compose-script";
import { containerName } from "../deploy/deploy-script";

/**
 * How a Tugra app that runs MinIO is recognised, where its root credentials live and how the helper reaches it. Pure.
 *
 * Mahzen (ghcr.io/simeraycom/mahzen) replaces MinIO in place: the same S3 API on the same port, and it reads MAHZEN_ROOT_* first and
 * MinIO's own names after them, so an app that moved from a MinIO image to Mahzen keeps its object backups.
 *
 * The credentials are the MinIO ROOT pair in the app's own (encrypted) env. The names vary with where the stack came from:
 * the MinIO image itself uses MINIO_ROOT_USER / MINIO_ROOT_PASSWORD (older: MINIO_ACCESS_KEY / MINIO_SECRET_KEY), a Coolify
 * service template generates SERVICE_USER_MINIO / SERVICE_PASSWORD_MINIO and points MINIO_ROOT_* at them. A value that is still
 * an unresolved reference (`${SERVICE_USER_MINIO}`, `$SERVICE_...`) is skipped, so the next pair is tried.
 */
export const MINIO_CRED_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["MAHZEN_ROOT_USER", "MAHZEN_ROOT_PASSWORD"], // Mahzen's own names win, as they do in Mahzen itself (cmd/mahzen/main.go)
  ["MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD"],
  ["MINIO_ACCESS_KEY", "MINIO_SECRET_KEY"],
  ["SERVICE_USER_MINIO", "SERVICE_PASSWORD_MINIO"],
  ["MINIO_SERVER_ACCESS_KEY", "MINIO_SERVER_SECRET_KEY"],
];

const usable = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\r\n\0]/.test(v) && !/\$\{|^\$[A-Za-z_]/.test(v);

/** The MinIO root credentials from an app env, or null when none of the known name pairs holds a usable value. */
export function minioCredentials(env: Record<string, unknown> | null | undefined): { accessKey: string; secretKey: string } | null {
  if (!env || typeof env !== "object") return null;
  for (const [u, p] of MINIO_CRED_PAIRS) if (usable(env[u]) && usable(env[p])) return { accessKey: env[u] as string, secretKey: env[p] as string };
  // Prefixed variants (a stack that namespaces its variables): NAME_MINIO_ROOT_USER + NAME_MINIO_ROOT_PASSWORD.
  for (const k of Object.keys(env)) {
    const m = /^(.*)MINIO_ROOT_USER$/.exec(k);
    if (m && m[1] && usable(env[k]) && usable(env[`${m[1]}MINIO_ROOT_PASSWORD`])) return { accessKey: env[k] as string, secretKey: env[`${m[1]}MINIO_ROOT_PASSWORD`] as string };
  }
  return null;
}

/** The env of an app row: decrypted `envEnc` when present, else the legacy plain `env` column. Throws when it is unreadable. */
export function readAppEnv(row: { env: unknown; envEnc: string | null }, decrypt: (v: string) => string): Record<string, unknown> {
  const env = row.envEnc ? (JSON.parse(decrypt(row.envEnc)) as unknown) : row.env;
  if (!env || typeof env !== "object" || Array.isArray(env)) throw new Error("env is not an object");
  return env as Record<string, unknown>;
}

const MINIO_IMAGE = /minio/i;
/** The Mahzen server image (any registry or mirror): the repository's last part is exactly `mahzen`. */
const MAHZEN_IMAGE = /(^|\/)mahzen([:@]|$)/;
/** An image that is the MinIO server, or Mahzen in its place (not the `mc` client image, not a console-only image). */
export function isMinioServerImage(image: string): boolean {
  const i = image.toLowerCase();
  if (MAHZEN_IMAGE.test(i)) return true;
  return MINIO_IMAGE.test(i) && !/(^|\/)mc([:@]|$)/.test(i) && !/console/.test(i);
}

/** Services of the app's compose that run a MinIO server image, from the adopted registration or the stored compose text. */
export function minioServices(app: { source: string; image: string | null; composeFile: string | null; composeAdopt: unknown }): string[] {
  const out = new Set<string>();
  const adopt = app.composeAdopt as { services?: Array<{ name?: unknown; image?: unknown }> } | null;
  if (adopt && Array.isArray(adopt.services)) {
    for (const s of adopt.services) if (typeof s?.name === "string" && typeof s?.image === "string" && isMinioServerImage(s.image)) out.add(s.name);
  }
  if (app.composeFile) {
    // Cheap structural scan (no YAML parser): a service is a 2-space-indented key under `services:`; its `image:` and `entrypoint:` follow.
    // A service that replaces the image's entrypoint is not the server unless that entrypoint still starts it: a template's one-shot bucket
    // setup (`entrypoint: sh -c "mc ..."`) runs on the same MinIO build, because that build is also where `mc` lives now, while a server
    // may well name its own entrypoint (`entrypoint: ["minio", "server", "/data"]`, or a shell that runs `minio server`).
    let svc: string | null = null;
    const servers = new Set<string>();
    const ownEntrypoint = new Set<string>();
    const ownCommand = new Set<string>();
    const body = new Map<string, string[]>();
    for (const line of app.composeFile.split(/\r?\n/)) {
      const k = /^ {2}([A-Za-z0-9][A-Za-z0-9_.-]*):\s*$/.exec(line);
      if (k) svc = k[1];
      else if (/^[^\s#]/.test(line)) svc = null; // a top-level key (volumes:, networks:) ends the services; a comment does not
      if (!svc || k) continue;
      body.set(svc, [...(body.get(svc) ?? []), line]);
      const im = /^\s+image:\s*["']?([^\s"']+)/.exec(line);
      if (im && isMinioServerImage(im[1])) servers.add(svc);
      if (/^ {4}entrypoint:/.test(line)) ownEntrypoint.add(svc);
      if (/^ {4}command:/.test(line)) ownCommand.add(svc);
    }
    // the image's own command starts the server; a service that names its own entrypoint or command is one only if that still starts it
    // (a one-shot `command: ["init", "/data"]` on the same build is not)
    for (const s of servers) if ((!ownEntrypoint.has(s) && !ownCommand.has(s)) || startsMinioServer((body.get(s) ?? []).join("\n"))) out.add(s);
  }
  return [...out];
}

/** A service's own entrypoint/command still starts the MinIO server (`minio server …`, or `server …` with no `mc` call in it). */
function startsMinioServer(serviceText: string): boolean {
  const t = serviceText.replace(/^\s+image:.*$/gm, "");
  if (/\bminio["',\s]+server\b/.test(t)) return true;
  return /(^|[\s"'[,])server([\s"',\]]|$)/.test(t) && !/(^|[\s"'/;&|(])mc\s/.test(t);
}

/** Does this app run MinIO (an IMAGE app on a MinIO image, or a compose stack with a MinIO service)? */
export function runsMinio(app: { source: string; image: string | null; composeFile: string | null; composeAdopt: unknown }): boolean {
  if (app.source !== "COMPOSE") return !!app.image && isMinioServerImage(app.image);
  return minioServices(app).length > 0;
}

/** Where the helper's host script finds the MinIO container: a compose project (+ optional service) or a plain container name. */
export type MinioTarget = { kind: "compose"; project: string; service: string | null } | { kind: "container"; name: string };

export function minioTargetOf(app: { id: string; source: string; composeAdopt?: unknown; image?: string | null; composeFile?: string | null }, service: string | null): MinioTarget {
  if (app.source === "COMPOSE") {
    // No service chosen: the stack's one MinIO server, when there is exactly one. Left to the host script, the first running container on a
    // MinIO image would do, and a bucket-setup container on the same build can still be running.
    const known = service ? [] : minioServices({ source: app.source, image: app.image ?? null, composeFile: app.composeFile ?? null, composeAdopt: app.composeAdopt ?? null });
    return { kind: "compose", project: composeProject(app), service: service ?? (known.length === 1 ? known[0] : null) };
  }
  return { kind: "container", name: containerName(app) };
}
