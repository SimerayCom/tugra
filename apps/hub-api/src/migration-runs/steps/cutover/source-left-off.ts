import type { CodeParams } from "../../core/dto";
import type { StepContext } from "../../core/run-contract";
import type { FreezeRecord } from "../data/data-contract";
import type { CutoverWorld } from "./cutover-world.service";

const NAMES_MAX = 20;

/** What the freeze left switched off on the source. An abort puts it back; the end of the move and a reverse do not, so both say it. */
export interface SourceLeftOff {
  /** What this run stopped there, by name. */
  stopped: string[];
  /** The source was stopped by hand or by the host script: the hub has no list. */
  unlisted: boolean;
  /** Applications whose auto-deploy the freeze switched off in Coolify, by name. */
  autoDeployOff: string[];
  /** Applications whose auto-deploy it could not switch off (or read): a push may still start the old copy. */
  autoDeployOn: string[];
}

/** Read from FREEZE's record. A resource the hub has no name for is called by its id on the source. */
export async function sourceLeftOff(ctx: StepContext, world: CutoverWorld): Promise<SourceLeftOff> {
  const rec = (ctx.stepState("FREEZE").compensation as { freeze?: Partial<FreezeRecord> } | null)?.freeze;
  const none: SourceLeftOff = { stopped: [], unlisted: false, autoDeployOff: [], autoDeployOn: [] };
  if (!rec) return none;
  if (rec.controller === "agent") return { ...none, stopped: [...(rec.containers ?? []), ...(rec.services ?? [])].map((c) => c.name) };
  if (rec.controller !== "api") return { ...none, unlisted: true };
  const stopped = rec.api ?? [];
  // no mark = frozen by a hub that did not record whether the switch was made: nothing is claimed about it
  const marked = [...stopped, ...(rec.idle ?? [])].filter((r) => r.autoDeployOff !== undefined);
  const names = ctx.run.opId ? await world.itemNames(ctx.run.opId, [...stopped, ...marked].map((r) => r.itemRef)) : new Map<string, string>();
  const name = (r: { itemRef: string; uuid: string }): string => names.get(r.itemRef) ?? r.uuid;
  return { stopped: stopped.map(name), unlisted: false, autoDeployOff: marked.filter((r) => r.autoDeployOff).map(name), autoDeployOn: marked.filter((r) => !r.autoDeployOff).map(name) };
}

/** The names a message shows; its `count` says how many there are in all. */
export const shownNames = (names: readonly string[]): string[] => names.slice(0, NAMES_MAX);

/** What a reverse leaves to the owner on the source: traffic goes back there, but nothing is started. */
export function reverseSourceSteps(s: SourceLeftOff): Array<{ code: string; params?: CodeParams }> {
  return [
    ...(s.stopped.length ? [{ code: "cutover.reverse-source-stopped", params: { count: s.stopped.length, names: shownNames(s.stopped) } }] : []),
    ...(s.unlisted ? [{ code: "cutover.reverse-source-stopped-unlisted" }] : []),
    ...(s.autoDeployOff.length ? [{ code: "cutover.reverse-source-auto-deploy", params: { count: s.autoDeployOff.length, names: shownNames(s.autoDeployOff) } }] : []),
  ];
}
