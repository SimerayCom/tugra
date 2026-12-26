import type { ImportNotMoved, ImportPlan, ImportServiceChoice, ImportServicePreview } from "./types";

/** The stack items of a plan, in the environment (source server) they run on. */
export interface StackRow {
  itemRef: string;
  name: string;
  env: string;
  envName: string;
  containers: number;
  volumes: number;
  /** Total size of its volumes, or null when the source did not give every size. */
  bytes: number | null;
}

/** What the person picked: which stacks, and the server each goes to when it is not the common one. */
export interface StackPick {
  selected: ReadonlySet<string>;
  target: string;
  targets: Readonly<Record<string, string>>;
}

export type StackOutcome = "moves" | "changed" | "not-moved";

export type StackBlocker =
  | { code: "offline"; server: string; itemRef?: undefined }
  | { code: "port"; itemRef: string; name: string; server: string; port: string; usedBy?: string }
  | { code: "name"; itemRef: string; name: string }
  | { code: "files"; itemRef: string; name: string; files: string[] }
  | { code: "variables"; itemRef: string; name: string; keys: string[] }
  | { code: "refused"; itemRef: string; name: string };

const envOf = (itemRef: string): string => itemRef.split(":")[1] ?? "";

export function stackRows(plan: ImportPlan): StackRow[] {
  const names = new Map((plan.preflight?.hosts ?? []).map((h) => [h.ref, h.name]));
  const byRef = new Map((plan.preflight?.services ?? []).map((s) => [s.itemRef, s]));
  return plan.items
    .filter((i) => i.kind === "service")
    .map((i) => {
      const pre = byRef.get(i.itemRef);
      const volumes = pre?.volumes ?? [];
      const sized = volumes.every((v) => v.bytes !== undefined);
      return { itemRef: i.itemRef, name: i.name, env: envOf(i.itemRef), envName: names.get(envOf(i.itemRef)) ?? envOf(i.itemRef), containers: pre?.members ?? 0, volumes: volumes.length, bytes: sized ? volumes.reduce((n, v) => n + v.bytes!, 0) : null };
    })
    .sort((a, b) => a.envName.localeCompare(b.envName) || a.name.localeCompare(b.name));
}

export const targetOf = (pick: StackPick, itemRef: string): string => pick.targets[itemRef] || pick.target;

/** The choice of every stack: left out, or its server. Sent whole, so the hub never has to guess a default. */
export function stackChoices(rows: readonly StackRow[], pick: StackPick, names: Readonly<Record<string, string>> = {}): Record<string, ImportServiceChoice> {
  return Object.fromEntries(
    rows.map((r) => [r.itemRef, pick.selected.has(r.itemRef) ? { targetServerId: targetOf(pick, r.itemRef), ...(names[r.itemRef]?.trim() ? { name: names[r.itemRef].trim() } : {}) } : { skip: true }]),
  );
}

export function outcomeOf(card: ImportServicePreview): StackOutcome {
  if (card.verdict === "skipped") return "not-moved";
  return card.notCarried.length > 0 || card.members.some((m) => m.status === "dropped") ? "changed" : "moves";
}

export const portText = (p: { hostPort: number; hostPortEnd?: number; protocol: string }): string => `${p.hostPort}${p.hostPortEnd ? `-${p.hostPortEnd}` : ""}${p.protocol === "udp" ? "/udp" : ""}`;

/** Everything that stops the start, for the picked stacks only. Empty = nothing does. */
export function stackBlockers(cards: readonly ImportServicePreview[], pick: StackPick, servers: ReadonlyArray<{ id: string; name: string; status?: string }>): StackBlocker[] {
  const picked = cards.filter((c) => pick.selected.has(c.itemRef));
  const serverName = (id: string): string => servers.find((s) => s.id === id)?.name ?? id;
  const out: StackBlocker[] = [];
  for (const id of new Set(picked.map((c) => targetOf(pick, c.itemRef)))) {
    if (servers.find((s) => s.id === id)?.status !== "ONLINE") out.push({ code: "offline", server: serverName(id) });
  }
  for (const c of picked) {
    if (c.verdict === "skipped") {
      out.push({ code: "refused", itemRef: c.itemRef, name: c.name });
      continue;
    }
    if (c.nameClash) out.push({ code: "name", itemRef: c.itemRef, name: c.name });
    if (!c.env.secretsAvailable || c.env.missing.length) out.push({ code: "variables", itemRef: c.itemRef, name: c.name, keys: c.env.missing });
    if (c.files.needed.length) out.push({ code: "files", itemRef: c.itemRef, name: c.name, files: c.files.needed });
    for (const p of c.ports ?? []) if (p.inUse) out.push({ code: "port", itemRef: c.itemRef, name: c.name, server: serverName(targetOf(pick, c.itemRef)), port: portText(p), ...(p.usedBy ? { usedBy: p.usedBy } : {}) });
  }
  return out;
}

const KIND_ORDER: ImportNotMoved["kind"][] = ["stack", "environment", "container", "volume", "registry"];
export const sortNotMoved = (rows: readonly ImportNotMoved[]): ImportNotMoved[] => [...rows].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.name.localeCompare(b.name));
