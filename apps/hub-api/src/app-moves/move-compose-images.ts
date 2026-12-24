import { composeMembersCmd } from "../common/compose-members";
import { composeProject } from "../deploy/compose-script";
import { isLocalExactRef, localExactRef } from "../importer/exact-image";
import { shq } from "../deploy/deploy-script";
import { carryOf, parseAppCarry, type ComposeCarry } from "../deploy/compose-carry";

/**
 * A compose app's move carries the images its containers RUN, not whatever each tag points at on the day of the move. The source names the
 * exact image id of every running container of the stack and the carrier moves each one under a Tugra-owned tag that names the app and the
 * image id (`localhost/tugra-exact/app-<id>:<12 hex>`). That tag is the MOVE'S OWN ref: it stays on the target, and the target's deploy runs
 * each carried service from it through a per-service compose override (image = that ref, pulling off; see composeOverride). A ref the
 * compose file names (`nginx:1.25`) is never written on the target: another app on that server may hold or pull it at any moment, and a
 * check-then-tag can never be made safe against that. Pure builders and parsers, plus one orchestration with its hosts injected.
 */

const MARK = "TUGRA_CIMG";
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
  /** Every ref the compose file asks this image under (what the user sees in the notes; never written anywhere). */
  refs: string[];
  /** The services that run this image, each with the ref the compose file declares for it. */
  members: { service: string; original: string }[];
}

/**
 * (source, read-only) One `TUGRA_CIMG <service> <image id> <ref>` line per container of the stack: the running ones first, then every
 * container of the project (a stopped stack is carried too: a project undo stops its stack before it moves it back). The first line of a
 * service decides (see composeCarryGroups).
 */
export function composeRunningImagesScript(app: { id: string; composeAdopt?: unknown }): string {
  const members = (all: boolean) => composeMembersCmd(composeProject(app), { all });
  const inspect = `  docker inspect -f '${MARK} {{index .Config.Labels "com.docker.compose.service"}} {{.Image}} {{.Config.Image}}' "$c"`;
  return [`for c in $(${members(false)}); do`, inspect, "done", `for c in $(${members(true)}); do`, inspect, "done"].join("\n");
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

/**
 * One group per distinct image id. Refs with no name to give (a digest pin, a bare id, another record's exact tag) are left out. An image
 * that runs under THIS app's own exact tag (a service an earlier move already carried) is carried again under that same tag, with the
 * original ref the app's durable record keeps for it; without that record it is left to the existing paths.
 */
export function composeCarryGroups(app: { id: string; serverId?: string | null; composeCarry?: unknown }, images: readonly ComposeImage[]): ComposeCarryGroup[] {
  const groups = new Map<string, ComposeCarryGroup>();
  const previous = parseAppCarry(app.composeCarry, app.serverId);
  const seen = new Set<string>();
  for (const img of images) {
    if (seen.has(img.service)) continue; // the first container listed for a service (a running one) decides; older stopped ones do not
    seen.add(img.service);
    let original = img.ref;
    if (img.ref.includes("@") || BARE_ID_RE.test(img.ref)) continue;
    if (isLocalExactRef(img.ref)) {
      const prev = carryOf(previous, img.service);
      if (!prev || prev.exact !== img.ref) continue;
      original = prev.original;
    }
    let g = groups.get(img.id);
    if (!g) {
      const exact = localExactRef("app", app.id, img.id);
      if (!exact) continue;
      g = { id: img.id, exact, refs: [], members: [] };
      groups.set(img.id, g);
    }
    if (isLocalExactRef(img.ref) && img.ref !== g.exact) continue; // an exact tag of ANOTHER image id than the one it runs: not ours to name
    if (!g.refs.includes(original)) g.refs.push(original);
    g.members.push({ service: img.service, original });
  }
  return [...groups.values()];
}

/** (source) Give the image its travel tag. */
export function tagComposeImageScript(id: string, exact: string): string {
  return `set -e\ndocker tag ${shq(id)} ${shq(exact)}`;
}

/** (target, read-only) Prints `TUGRA_CIMG_HAS` when every ref names this very image there. Asked of the move's OWN ref only: that is where a carried image lives (an earlier step of the same project move may have put it there). */
export function targetHasComposeImageScript(id: string, refs: readonly string[]): string {
  const checks = refs.map((r) => `[ "$(docker image inspect -f '{{.Id}}' ${shq(r)} 2>/dev/null)" = ${shq(id)} ]`);
  return `if ${checks.join(" && ")}; then echo ${shq(HAS)}; fi`;
}

/** (target, read-only) Exit 0 only when the move's ref names exactly this image: the carried image really is where the deploy will look for it. */
export function targetHoldsComposeImageScript(id: string, exact: string): string {
  return `[ "$(docker image inspect -f '{{.Id}}' ${shq(exact)} 2>/dev/null)" = ${shq(id)} ]`;
}

/** Drop move-owned tags (never forced: an image a container uses keeps its other tags). The source's travel tags after the carry; the target's when the move is rolled back. */
export function dropComposeCarryScript(exacts: readonly string[]): string {
  return `docker rmi ${exacts.map(shq).join(" ")} >/dev/null 2>&1 || true`;
}

export interface ComposeCarryDeps {
  /** One agent command on a host. */
  cmd(serverId: string, script: string): Promise<{ exitCode: number; output: string }>;
  /** The image carrier for one travel tag (`idx` is its staging index). Throws an error with `reason` (as ImageCarryError does). */
  ensure(ref: string, idx: number): Promise<void>;
  /** Called with a move-owned tag BEFORE the carrier starts putting it on the target, so a later failure (an agent that drops) still knows to remove it. */
  created?(tag: string): Promise<void> | void;
  note(line: string): void;
}

/**
 * Carry the running images of a compose app from the source to the target. Best effort for everything that can still be got by pulling
 * (nothing running, an image too large, a full disk): it is noted and the stack pulls as before. An agent that goes offline is rethrown.
 * Returns how many images travelled and, per service, the move-owned ref its image now sits under on the target (only the services whose
 * image really is there).
 */
export async function carryComposeImages(
  deps: ComposeCarryDeps,
  app: { id: string; composeAdopt?: unknown; serverId?: string | null; composeCarry?: unknown },
  srcServerId: string,
  dstServerId: string,
  baseIdx: number,
): Promise<{ carried: number; refs: ComposeCarry; created: string[] }> {
  const listed = await deps.cmd(srcServerId, composeRunningImagesScript(app));
  const groups = listed.exitCode === 0 ? composeCarryGroups({ ...app, serverId: app.serverId ?? srcServerId }, parseComposeImages(listed.output)) : [];
  if (groups.length === 0) {
    deps.note("no running image of the stack to carry: the target pulls what the compose file names");
    return { carried: 0, refs: {}, created: [] };
  }
  let carried = 0;
  const refs: ComposeCarry = {};
  const tagged: string[] = [];
  const created: string[] = []; // tags THIS carry put on the target (one the target already held is not ours to remove)
  try {
    for (const [i, g] of groups.entries()) {
      try {
        const has = await deps.cmd(dstServerId, targetHasComposeImageScript(g.id, [g.exact]));
        if (!(has.exitCode === 0 && has.output.includes(HAS))) {
          const t = await deps.cmd(srcServerId, tagComposeImageScript(g.id, g.exact));
          if (t.exitCode !== 0) throw new Error("the image could not be tagged for the travel");
          tagged.push(g.exact);
          created.push(g.exact);
          await deps.created?.(g.exact);
          await deps.ensure(g.exact, baseIdx + i);
          const v = await deps.cmd(dstServerId, targetHoldsComposeImageScript(g.id, g.exact));
          if (v.exitCode !== 0) throw new Error("the carried image is not on the target");
        }
        for (const m of g.members) refs[m.service] = { exact: g.exact, original: m.original, ...(created.includes(g.exact) ? { created: true as const } : {}) };
        carried++;
      } catch (e) {
        if ((e as { reason?: unknown }).reason === "agent_offline") throw e;
        deps.note(`the image of ${g.refs.join(", ")} could not be carried (${e instanceof Error ? e.message.slice(0, 160) : "error"}): the target pulls it`);
      }
    }
  } finally {
    if (tagged.length) await deps.cmd(srcServerId, dropComposeCarryScript(tagged)).catch(() => undefined);
  }
  deps.note(`${carried} running image(s) of the stack carried to the target (no new download); the stack runs them from the move's own tags`);
  return { carried, refs, created };
}
