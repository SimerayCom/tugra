/**
 * Which source hosts a run covers and which of its items live on each (pure). Every plan item ref carries the Coolify server
 * uuid it lives on (`app:<serverRef|_>:<uuid>`, `database:...`, `volume:<serverRef|_>:<uuid>:<vol>`); a run's `serverMap` names the
 * hosts the owner placed explicitly. The `coolify-host-loop` runner and the per-host inventory loop over the union.
 */
import { hostLoopTargets, type ServerMapped } from "../../../core/run-contract";
import type { DataSnapshot } from "../data-contract";
import type { MigratorPhase } from "../data-logic";

export type HostItems = Pick<DataSnapshot, "databases" | "volumes" | "apps" | "services">;

/** The server ref inside an item ref, or `_` when the source did not say (`app:_:<uuid>`). */
export const serverRefOfItem = (itemRef: string): string => itemRef.split(":")[1] ?? "_";

/** Every source host of the run, sorted: the serverMap's keys and the refs of the plan items (the unknown `_` is not a host). */
export function sourceHostsOf(run: ServerMapped, items: HostItems): string[] {
  const hosts = new Set<string>(hostLoopTargets(run).map((t) => t.sourceServerRef));
  for (const ref of [...items.databases.map((d) => d.itemRef), ...items.volumes.map((v) => v.itemRef), ...items.apps.map((a) => a.itemRef), ...items.services.map((s) => s.itemRef)]) {
    const sr = serverRefOfItem(ref);
    if (sr !== "_") hosts.add(sr);
  }
  return [...hosts].sort();
}

/** The data items (databases and the volumes that move) of one host: what a host's migrator is restricted to with `--only`. */
export function dataItemsOfHost(host: string, items: Pick<DataSnapshot, "databases" | "volumes">): string[] {
  return [...items.databases.map((d) => d.itemRef), ...items.volumes.filter((v) => !v.excluded).map((v) => v.itemRef)].filter((r) => serverRefOfItem(r) === host).sort();
}

/**
 * The items of one host a migrator PHASE works on. The warm-db phase runs with `--arms databases`: a host that only holds volumes has
 * nothing to do in it, so it gets no migrator (one that starts there finds no target and looks like a failed copy).
 */
export function phaseItemsOfHost(phase: MigratorPhase, host: string, items: Pick<DataSnapshot, "databases" | "volumes">): string[] {
  return dataItemsOfHost(host, phase === "warm-db" ? { databases: items.databases, volumes: [] } : items);
}

/** The data items still to copy that the source did not place on a server (`_`): the loop can start no migrator for them. */
export const unplacedDataItems = (items: Pick<DataSnapshot, "databases" | "volumes">): string[] =>
  dataItemsOfHost("_", { databases: items.databases.filter((d) => !d.unsupportedReason && d.task !== "done"), volumes: items.volumes.filter((v) => v.state !== "DONE") });

/** `app itemRef -> custom container name prefix` of the apps that have one (their container is `<prefix>-<timestamp>`, not `<uuid>-<timestamp>`). */
export const containerPrefixesOfSnapshot = (items: Pick<DataSnapshot, "apps">): Map<string, string> =>
  new Map(items.apps.filter((a) => !!a.containerPrefix).map((a) => [a.itemRef, a.containerPrefix as string] as const));

/** Every itemRef of the plan (for the cross-check). */
export const planRefsOf = (items: HostItems): string[] => [...items.databases.map((d) => d.itemRef), ...items.volumes.map((v) => v.itemRef), ...items.apps.map((a) => a.itemRef), ...items.services.map((s) => s.itemRef)];
