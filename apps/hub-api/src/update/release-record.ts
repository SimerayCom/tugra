import { z } from "zod";
import { verifyEd25519 } from "../servers/agent-auth";
import { derivePublicKeyB64, seedToPrivateKey, signDetached } from "./manifest-merge";
import type { ChannelEntry } from "./update-manifest";

/**
 * One permanent, signed record per release, published at `releases/<version>/RELEASE.json` (+ `.sig`) next to versions.json.
 * versions.json only keeps the newest release of each channel; this record keeps what an OLDER release was: its commit, the
 * digest of each image and of its signed host files list. A cloud image or a reinstall of that exact release reads it instead
 * of trusting a tag. It holds nothing that changes on a re-run of the same version's publish step (no publish time), and the
 * first record written for a version is the one that stays.
 */
export const RELEASE_RECORD_SCHEMA = "tugra-release v1";
export const RELEASE_RECORD_NAME = "RELEASE.json";
export const RELEASE_RECORD_SIG_NAME = "RELEASE.json.sig";
const MAX_RECORD_BYTES = 16 * 1024;

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const recordSchema = z
  .object({
    schema: z.literal(RELEASE_RECORD_SCHEMA),
    version: z.string().min(1).max(64),
    channel: z.string().min(1).max(32),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    hubImage: z.string().max(256).optional(),
    webImage: z.string().max(256).optional(),
    imageDigests: z.object({ hub: hex64, web: hex64, updater: hex64, agent: hex64 }).strict(),
    agentSha256: z.record(z.string().regex(/^[a-z0-9_]{1,16}$/), hex64).optional(),
    hostFilesDigest: hex64,
    changelogUrl: z.string().url().max(2048).optional(),
  })
  .strict();
export type ReleaseRecord = z.infer<typeof recordSchema>;

export class ReleaseRecordError extends Error {}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const src = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(src).sort().map((k) => [k, sortKeys(src[k])]));
  }
  return value;
}

/** The record of a release from its (already normalised) channel entry. Throws when anything a record must hold is missing. */
export function buildReleaseRecord(entry: ChannelEntry, channel: string, commit: string): ReleaseRecord {
  if (!channel) throw new Error("release record: no channel");
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("release record: the commit must be a full 40-hex id");
  const d = entry.imageDigests ?? {};
  for (const k of ["hub", "web", "updater", "agent"] as const) {
    if (!d[k]) throw new Error(`release record: no ${k} image digest`);
  }
  if (!entry.hostFilesDigest) throw new Error("release record: no hostFilesDigest");
  const record = {
    schema: RELEASE_RECORD_SCHEMA,
    version: entry.version,
    channel,
    commit,
    ...(entry.hubImage ? { hubImage: entry.hubImage } : {}),
    ...(entry.webImage ? { webImage: entry.webImage } : {}),
    imageDigests: { hub: d.hub, web: d.web, updater: d.updater, agent: d.agent },
    ...(entry.agentSha256 && Object.keys(entry.agentSha256).length ? { agentSha256: entry.agentSha256 } : {}),
    hostFilesDigest: entry.hostFilesDigest,
    ...(entry.changelogUrl ? { changelogUrl: entry.changelogUrl } : {}),
  };
  const parsed = recordSchema.safeParse(record);
  if (!parsed.success) throw new Error(`release record: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  return parsed.data;
}

/** Sorted keys, no whitespace, no trailing newline: the exact bytes that are signed. */
export function canonicalizeReleaseRecord(record: ReleaseRecord): string {
  return JSON.stringify(sortKeys(record));
}

/** Sign the canonical record, and prove the verifier below accepts it before anything is written. */
export function signReleaseRecord(record: ReleaseRecord, seedB64: string): { body: string; sig: string; publicKeyB64: string } {
  const body = canonicalizeReleaseRecord(record);
  const priv = seedToPrivateKey(seedB64);
  const sig = signDetached(priv, body);
  const publicKeyB64 = derivePublicKeyB64(priv);
  if (!verifyEd25519(publicKeyB64, body, sig)) throw new Error("release record: the signature just made does not verify");
  return { body, sig, publicKeyB64 };
}

/** The record of `version`, only when its signature verifies over the exact bytes and it has the expected shape. */
export function verifyReleaseRecord(body: string, sig: string, publicKeyB64: string, version: string): ReleaseRecord {
  if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > MAX_RECORD_BYTES) throw new ReleaseRecordError("record too large");
  if (!verifyEd25519(publicKeyB64, body, sig.trim())) throw new ReleaseRecordError("bad signature");
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new ReleaseRecordError("malformed record");
  }
  const parsed = recordSchema.safeParse(raw);
  if (!parsed.success) throw new ReleaseRecordError("unexpected record shape");
  if (parsed.data.version !== version) throw new ReleaseRecordError(`the record is for version ${parsed.data.version}, not ${version}`);
  return parsed.data;
}
