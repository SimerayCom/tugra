import { composeProject } from "../deploy/compose-script";
import { isLocalExactRef, localExactRef } from "../importer/exact-image";
import { shq } from "../deploy/deploy-script";

/**
 * A compose app's move carries the images its containers RUN, not whatever each tag points at on the day of the move. The source names the
 * exact image id of every running container of the stack, the carrier moves each one under a Tugra-owned travel tag, and the target tags it
 * with the ref the compose file asks for (only where that ref is free: another app's image is never moved by a tag). A plain `compose up`
 * then finds the images it needs on the host and pulls nothing. Pure builders and parsers, plus one orchestration with its hosts injected.
 */

const MARK = "TUGRA_CIMG";
const KEPT = "TUGRA_CIMG_KEPT";
const TAGGED = "TUGRA_CIMG_TAGGED";
const HAS = "TUGRA_CIMG_HAS";
const LINE = /^TUGRA_CIMG (\S+) (sha256:[a-f0-9]{64}) (\S+)$/;
const SERVICE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
/** A ref a tag can be given: no digest pin, no shell characters. */
const REF_RE = /^[a-z0-9][A-Za-z0-9._/:-]{0,254}$/;
const BARE_ID_RE = /^[a-f0-9]{12,64}$/;

export interface ComposeImage {
  service: string;
  id: string;
  ref: string;
}

export interface ComposeCarryGroup {
  /** `sha256:<64 hex>` as the source's docker reports it. */
  id: string;
  /** The Tugra-owned travel tag the carrier moves. */
  exact: string;
  /** Every ref the compose file asks this image under. */
  refs: string[];
}

/** (source, read-only) One `TUGRA_CIMG <service> <image id> <ref>` line per running container of the stack. */
export function composeRunningImagesScript(app: { id: string; composeAdopt?: unknown }): string {
  return [
    `for c in $(docker ps -q --filter ${shq(`label=com.docker.compose.project=${composeProject(app)}`)}); do`,
    `  docker inspect -f '${MARK} {{index .Config.Labels "com.docker.compose.service"}} {{.Image}} {{.Config.Image}}' "$c"`,
    "done",
  ].join("\n");
}

export function parseComposeImages(output: string): ComposeImage[] {
  const out: ComposeImage[] = [];
  for (const raw of output.split("\n")) {
    const m = LINE.exec(raw.trim());
    if (!m || !SERVICE_RE.test(m[1]) || !REF_RE.test(m[3])) continue;
    out.push({ service: m[1], id: m[2], ref: m[3] });
  }
  return out;
}

/** One group per distinct image id. Refs with no name to give (a digest pin, a bare id, an image Tugra already carries by its exact tag) are left out. */
export function composeCarryGroups(app: { id: string }, images: readonly ComposeImage[]): ComposeCarryGroup[] {
  const groups = new Map<string, ComposeCarryGroup>();
  for (const img of images) {
    if (img.ref.includes("@") || isLocalExactRef(img.ref) || BARE_ID_RE.test(img.ref)) continue;
    let g = groups.get(img.id);
    if (!g) {
      const exact = localExactRef("app", app.id, img.id);
      if (!exact) continue;
      g = { id: img.id, exact, refs: [] };
      groups.set(img.id, g);
    }
    if (!g.refs.includes(img.ref)) g.refs.push(img.ref);
  }
  return [...groups.values()];
}

/** (source) Give the image its travel tag. */
export function tagComposeImageScript(id: string, exact: string): string {
  return `set -e\ndocker tag ${shq(id)} ${shq(exact)}`;
}

/** (target) Name the carried image as each ref the stack asks for, where that ref is free (or already is this image); say which ref was kept. */
export function adoptComposeImagesScript(exact: string, id: string, refs: readonly string[]): string {
  const lines = ["set -e"];
  for (const ref of refs) {
    lines.push(
      `cur=$(docker image inspect -f '{{.Id}}' ${shq(ref)} 2>/dev/null || true)`,
      `if [ -z "$cur" ]; then docker tag ${shq(exact)} ${shq(ref)}; echo ${shq(`${TAGGED} ${ref}`)}`,
      `elif [ "$cur" = ${shq(id)} ]; then echo ${shq(`${TAGGED} ${ref}`)}`,
      `else echo ${shq(`${KEPT} ${ref}`)}; fi`,
    );
  }
  lines.push(`docker rmi ${shq(exact)} >/dev/null 2>&1 || true`);
  return lines.join("\n");
}

/** (target, read-only) Prints `TUGRA_CIMG_HAS` when every ref already names this very image there (an earlier step of the same project move carried it). */
export function targetHasComposeImageScript(id: string, refs: readonly string[]): string {
  const checks = refs.map((r) => `[ "$(docker image inspect -f '{{.Id}}' ${shq(r)} 2>/dev/null)" = ${shq(id)} ]`);
  return `if ${checks.join(" && ")}; then echo ${shq(HAS)}; fi`;
}

export function parseKeptRefs(output: string): string[] {
  return [...output.matchAll(/^TUGRA_CIMG_KEPT (\S+)$/gm)].map((m) => m[1]).filter((r) => REF_RE.test(r));
}

/** (source) Drop the travel tags (never forced: an image a container uses keeps its other tags). */
export function dropComposeCarryScript(exacts: readonly string[]): string {
  return `docker rmi ${exacts.map(shq).join(" ")} >/dev/null 2>&1 || true`;
}

export interface ComposeCarryDeps {
  /** One agent command on a host. */
  cmd(serverId: string, script: string): Promise<{ exitCode: number; output: string }>;
  /** The image carrier for one travel tag (`idx` is its staging index). Throws an error with `reason` (as ImageCarryError does). */
  ensure(ref: string, idx: number): Promise<void>;
  note(line: string): void;
}

/**
 * Carry the running images of a compose app from the source to the target. Best effort for everything that can still be got by pulling
 * (nothing running, an image too large, a full disk): it is noted and the stack pulls as before. An agent that goes offline is rethrown.
 */
export async function carryComposeImages(
  deps: ComposeCarryDeps,
  app: { id: string; composeAdopt?: unknown },
  srcServerId: string,
  dstServerId: string,
  baseIdx: number,
): Promise<{ carried: number; kept: string[] }> {
  const listed = await deps.cmd(srcServerId, composeRunningImagesScript(app));
  const groups = listed.exitCode === 0 ? composeCarryGroups(app, parseComposeImages(listed.output)) : [];
  if (groups.length === 0) {
    deps.note("no running image of the stack to carry: the target pulls what the compose file names");
    return { carried: 0, kept: [] };
  }
  let carried = 0;
  const kept: string[] = [];
  const tagged: string[] = [];
  try {
    for (const [i, g] of groups.entries()) {
      try {
        const has = await deps.cmd(dstServerId, targetHasComposeImageScript(g.id, g.refs));
        if (has.exitCode === 0 && has.output.includes(HAS)) {
          carried++;
          continue;
        }
        const t = await deps.cmd(srcServerId, tagComposeImageScript(g.id, g.exact));
        if (t.exitCode !== 0) throw new Error("the image could not be tagged for the travel");
        tagged.push(g.exact);
        await deps.ensure(g.exact, baseIdx + i);
        const a = await deps.cmd(dstServerId, adoptComposeImagesScript(g.exact, g.id, g.refs));
        if (a.exitCode !== 0) throw new Error("the carried image could not be named on the target");
        for (const k of parseKeptRefs(a.output)) if (!kept.includes(k)) kept.push(k);
        carried++;
      } catch (e) {
        if ((e as { reason?: unknown }).reason === "agent_offline") throw e;
        deps.note(`the image of ${g.refs.join(", ")} could not be carried (${e instanceof Error ? e.message.slice(0, 160) : "error"}): the target pulls it`);
      }
    }
  } finally {
    if (tagged.length) await deps.cmd(srcServerId, dropComposeCarryScript(tagged)).catch(() => undefined);
  }
  deps.note(`${carried} running image(s) of the stack carried to the target (no new download)`);
  return { carried, kept };
}
