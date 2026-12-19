import { Injectable } from "@nestjs/common";
import { DEFAULT_PART_BYTES } from "../app-moves/part-size";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { PartTransferService } from "../app-moves/part-transfer.service";
import { transferPartResilient } from "../app-moves/part-retry";
import { MOVE_TIMEOUTS, buildMovePartStatScript, buildMoveSourcePartDropScript, parseMovePart } from "../app-moves/app-move-scripts";
import { isLocalExactRef } from "../importer/exact-image";
import {
  IMAGE_IDX_BASE,
  IMAGE_IDX_SPAN,
  buildImageLoadScript,
  buildImagePackScript,
  buildImageProbeScript,
  buildImageStagingDropScript,
  idMatchesTag,
  parseImageLoaded,
  parseImagePacked,
  parseImageProbe,
  type ImageProbe,
} from "./image-carry-scripts";

const GIB = 1024 ** 3;
const PART_BYTES = DEFAULT_PART_BYTES; // under Cloudflare's 100 MB request limit (part-size.ts)
const BUSY_WAIT_MS = 2000;
const RETRY_BACKOFF_MS = 2000;
const RETRY_BACKOFF_MAX_MS = 60_000;
/** The biggest image (as docker sizes it, uncompressed) a move carries. Larger is refused before anything is sent. */
export const MAX_IMAGE_BYTES = 40 * GIB;

/** A size in words: GiB when it is that big, MiB or bytes below (a limit can be set small). */
const sizeWords = (n: number): string => (n >= GIB ? `${Math.ceil(n / GIB)} GiB` : n >= 1024 ** 2 ? `${Math.ceil(n / 1024 ** 2)} MiB` : `${n} bytes`);

/** Why an image could not be carried. `reason` is a fixed code; the message is a worded sentence (names and ids, never script output). */
export type ImageCarryReason = "agent_offline" | "not_local_image" | "source_missing" | "source_unreadable" | "too_large" | "no_space" | "pack_failed" | "part_failed" | "transfer_failed" | "transfer_stalled" | "load_failed" | "id_mismatch";

export class ImageCarryError extends Error {
  constructor(
    readonly reason: ImageCarryReason,
    message: string,
  ) {
    super(message);
  }
}

export interface ImageCarryInput {
  /** The project move's id (a cuid; it names the staging directory on both hosts). */
  moveId: string;
  /** Staging index of this image inside the move: IMAGE_IDX_BASE.. (use {@link imageIdx}). */
  idx: number;
  srcServerId: string;
  dstServerId: string;
  /** A Tugra-owned local tag (`localhost/tugra-exact/...`). */
  ref: string;
  /** Called after every part that reached the target (done of total), so the caller can keep its heartbeat. */
  /** After each part: parts done, parts in all, and the bytes of the parts sent so far (what really crossed, compressed). */
  onProgress?: (done: number, total: number, bytes: number) => void;
}

export interface ImageCarryResult {
  /** False when the target already had exactly this image. */
  transferred: boolean;
  imageId: string;
  sizeBytes: number;
}

/** What the preview knows about one local image of a project. */
export interface ImageAssessment {
  ref: string;
  /** `present`: the target already has the exact image (nothing to carry). `carry`: the source has it, the target does not. `unavailable`: the source cannot give it (missing, unreadable, too large, a different image under the tag on the target). */
  state: "present" | "carry" | "unavailable";
  sizeBytes: number | null;
  reason?: ImageCarryReason;
}

/** The staging index of the n-th image carry of a move (wraps inside the reserved range; carries run one at a time). */
export const imageIdx = (n: number): number => IMAGE_IDX_BASE + (((n % IMAGE_IDX_SPAN) + IMAGE_IDX_SPAN) % IMAGE_IDX_SPAN);

/**
 * Carry a Tugra-owned local image (`localhost/tugra-exact/...`: it exists only on the box a takeover kept it on) from one server of a team to
 * another: `docker save` on the source, gzip, fixed-size parts, every part through the hub's memory-only relay with its size and sha256 checked
 * at both ends (the app move's transport, see PartTransferService), `docker load` on the target. The target must then report the SAME image id
 * the source holds; any difference fails closed. Nothing is staged on the hub and nothing is ever pulled or re-resolved from a registry.
 */
@Injectable()
export class ImageCarryService {
  /** Back-off between busy relay seats; tests set it to 0. */
  busyWaitMs = BUSY_WAIT_MS;
  /** Back-off after a failed attempt of a part (doubles, up to the max); tests set it to 0. */
  retryBackoffMs = RETRY_BACKOFF_MS;
  retryBackoffMaxMs = RETRY_BACKOFF_MAX_MS;
  /** The biggest image (as docker sizes it) this service carries; tests set a small one. */
  maxImageBytes = MAX_IMAGE_BYTES;

  constructor(
    private readonly agentWs: AgentWsServer,
    private readonly transfers: PartTransferService,
  ) {}

  private sleep(ms: number): Promise<void> {
    return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
  }

  private async cmd(serverId: string, script: string, timeoutMs: number): Promise<{ exitCode: number; output: string }> {
    try {
      return await this.agentWs.sendCommand(serverId, script, "backup", timeoutMs);
    } catch {
      throw new ImageCarryError("agent_offline", "a server's agent did not answer while the image was being carried");
    }
  }

  /** Is the image on this server (and how big)? A failed probe is an error, never "absent". */
  async probe(serverId: string, ref: string): Promise<ImageProbe> {
    const r = await this.cmd(serverId, buildImageProbeScript(ref), MOVE_TIMEOUTS.stat);
    const p = r.exitCode === 0 ? parseImageProbe(r.output) : null;
    if (!p) throw new ImageCarryError("source_unreadable", `the image "${ref}" could not be read on the server (docker did not answer)`);
    return p;
  }

  /**
   * For the preview: what a move would have to do about each local image. Reads only (two probes per image), changes nothing, never throws
   * for a refusal: an image the source cannot give is `unavailable` with its reason.
   */
  async assess(srcServerId: string, dstServerId: string, refs: readonly string[]): Promise<ImageAssessment[]> {
    const out: ImageAssessment[] = [];
    for (const ref of [...new Set(refs)]) {
      if (!isLocalExactRef(ref)) continue;
      try {
        const src = await this.probe(srcServerId, ref);
        if (!src.present) {
          out.push({ ref, state: "unavailable", sizeBytes: null, reason: "source_missing" });
          continue;
        }
        if (!idMatchesTag(src.id, ref)) {
          out.push({ ref, state: "unavailable", sizeBytes: src.sizeBytes, reason: "id_mismatch" });
          continue;
        }
        if (src.sizeBytes > this.maxImageBytes) {
          out.push({ ref, state: "unavailable", sizeBytes: src.sizeBytes, reason: "too_large" });
          continue;
        }
        const dst = await this.probe(dstServerId, ref).catch(() => null);
        if (dst?.present) out.push({ ref, state: dst.id === src.id ? "present" : "unavailable", sizeBytes: src.sizeBytes, ...(dst.id === src.id ? {} : { reason: "id_mismatch" as const }) });
        else out.push({ ref, state: "carry", sizeBytes: src.sizeBytes });
      } catch (e) {
        out.push({ ref, state: "unavailable", sizeBytes: null, reason: e instanceof ImageCarryError ? e.reason : "source_unreadable" });
      }
    }
    return out;
  }

  /** Make sure the target server has exactly the image the source holds under this tag. Idempotent: an image already there is left alone. */
  async ensureOnTarget(i: ImageCarryInput): Promise<ImageCarryResult> {
    if (!isLocalExactRef(i.ref)) throw new ImageCarryError("not_local_image", `"${i.ref}" is not a Tugra-owned local image tag, so it is never carried`);
    const src = await this.probe(i.srcServerId, i.ref);
    if (!src.present) throw new ImageCarryError("source_missing", `the image "${i.ref}" is not on the source server any more, so the move cannot give the target the identical image`);
    if (!idMatchesTag(src.id, i.ref)) throw new ImageCarryError("id_mismatch", `the tag "${i.ref}" does not name the image the source server holds under it (${src.id.slice(0, 19)}), so it is not carried`);
    if (src.sizeBytes > this.maxImageBytes) throw new ImageCarryError("too_large", `the image "${i.ref}" is ${sizeWords(src.sizeBytes)}, more than the ${sizeWords(this.maxImageBytes)} a move carries`);

    const dst = await this.probe(i.dstServerId, i.ref);
    if (dst.present) {
      if (dst.id === src.id) return { transferred: false, imageId: src.id, sizeBytes: src.sizeBytes };
      throw new ImageCarryError("id_mismatch", `the target server already holds a different image under "${i.ref}" (${dst.id.slice(0, 19)}, the source's is ${src.id.slice(0, 19)}), so nothing was changed`);
    }
    // the parts take about the image's size once on each host; a host that says it has less is refused before anything is written
    for (const [side, free] of [["source", src.freeKb], ["target", dst.freeKb]] as const) {
      if (free !== null && free * 1024 < src.sizeBytes) throw new ImageCarryError("no_space", `the ${side} server has less free disk space than the image "${i.ref}" needs to travel (${Math.ceil(src.sizeBytes / GIB)} GiB)`);
    }

    const drop = buildImageStagingDropScript(i.moveId, i.idx);
    try {
      await this.run(i, src.id, src.sizeBytes);
    } finally {
      // this image's staging directory only; the image the load made on the target is the caller's
      await Promise.allSettled([this.agentWs.sendCommand(i.srcServerId, drop, "backup", MOVE_TIMEOUTS.drop), this.agentWs.sendCommand(i.dstServerId, drop, "backup", MOVE_TIMEOUTS.drop)]);
    }
    return { transferred: true, imageId: src.id, sizeBytes: src.sizeBytes };
  }

  private async run(i: ImageCarryInput, sourceId: string, sizeBytes: number): Promise<void> {
    const packed = await this.cmd(i.srcServerId, buildImagePackScript({ moveId: i.moveId, idx: i.idx, ref: i.ref, partBytes: PART_BYTES }), MOVE_TIMEOUTS.pack(sizeBytes));
    const pk = packed.exitCode === 0 ? parseImagePacked(packed.output) : null;
    if (!pk) throw new ImageCarryError("pack_failed", `the image "${i.ref}" could not be packed on the source server`);

    let sent = 0;
    for (let p = 0; p < pk.parts; p++) {
      const st = await this.cmd(i.srcServerId, buildMovePartStatScript(i.moveId, i.idx, p), MOVE_TIMEOUTS.stat);
      const info = st.exitCode === 0 ? parseMovePart(st.output) : null;
      if (!info) throw new ImageCarryError("part_failed", `part ${p + 1} of the image "${i.ref}" could not be read on the source server`);
      await this.part(i, p, info);
      // freed only after both ends succeeded; a failed drop is harmless (the staging directory is removed afterwards)
      await this.agentWs.sendCommand(i.srcServerId, buildMoveSourcePartDropScript(i.moveId, i.idx, p), "backup", MOVE_TIMEOUTS.drop).catch(() => undefined);
      sent += info.size;
      i.onProgress?.(p + 1, pk.parts, sent);
    }

    const loaded = await this.cmd(i.dstServerId, buildImageLoadScript({ moveId: i.moveId, idx: i.idx, ref: i.ref, parts: pk.parts }), MOVE_TIMEOUTS.apply(sizeBytes));
    if (loaded.exitCode !== 0) throw new ImageCarryError("load_failed", `the target server could not load the image "${i.ref}"`);
    const id = parseImageLoaded(loaded.output);
    if (!id) throw new ImageCarryError("load_failed", `the target server did not report the image id of "${i.ref}" after loading it`);
    // the whole point: the target runs the IDENTICAL image, not one that merely carries the same tag
    if (id !== sourceId) throw new ImageCarryError("id_mismatch", `the image "${i.ref}" has another id on the target (${id.slice(0, 19)}) than on the source (${sourceId.slice(0, 19)}), so it was not accepted`);
  }

  /** One part through the relay (see transferPartResilient): back-off, a growing time budget, a named reason (a stall is not a plain failure). */
  private async part(i: ImageCarryInput, part: number, info: { size: number; sha256: string }): Promise<void> {
    const out = await transferPartResilient(
      this.transfers,
      { moveId: i.moveId, idx: i.idx, part, size: info.size, sha256: info.sha256, srcServerId: i.srcServerId, dstServerId: i.dstServerId },
      { sleep: (ms) => this.sleep(ms), backoffMs: this.retryBackoffMs, backoffMaxMs: this.retryBackoffMaxMs, busyBackoffMs: this.busyWaitMs, busyBackoffMaxMs: Math.max(this.busyWaitMs, 15_000) },
    );
    if (out.ok) return;
    if (out.reason === "agent_offline") throw new ImageCarryError("agent_offline", "a server's agent dropped while the image was being carried");
    if (out.reason === "stalled") throw new ImageCarryError("transfer_stalled", `part ${part + 1} of the image "${i.ref}" stalled: no data moved between the hub and the servers for two minutes, even after ${out.attempts} tries`);
    throw new ImageCarryError("transfer_failed", `part ${part + 1} of the image "${i.ref}" did not reach the target server`);
  }
}

/** Every Tugra-owned local image tag a piece of text mentions (a compose file's `image:` lines, an app's image field): distinct, in order. */
export function localImageRefsIn(...texts: ReadonlyArray<string | null | undefined>): string[] {
  const found = new Set<string>();
  for (const t of texts) {
    if (!t) continue;
    for (const m of t.matchAll(/localhost\/tugra-exact\/(?:app|database|service)-[a-z0-9][a-z0-9-]{0,62}:[0-9a-f]{12}(?![A-Za-z0-9._-])/g)) if (isLocalExactRef(m[0])) found.add(m[0]);
  }
  return [...found];
}
