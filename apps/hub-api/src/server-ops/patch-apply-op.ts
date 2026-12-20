import { createHash } from "node:crypto";
import {
  buildInstallPhasedScript,
  buildPatchRunScript,
  buildUpgradeAllScript,
  buildUpgradeExceptEngineScript,
  buildUpgradeOneScript,
  HOST_EXEC_PRELUDE,
  patchRunnerScript,
  wrapHostExec,
  type PatchGuard,
} from "./patch-script";

/**
 * `patch.apply`, the OS update of the agent's operation catalog (protocol v3). The hub sends what kind of update, the package (for one) and the
 * run's numbers; the agent builds the script from TEMPLATES of the hub's own builders it carries (agent/internal/opcatalog/scripts/patch-apply.json),
 * filling them with the validated values and computing the two base64 layers itself. The templates are generated here from the real builders and
 * the hub's test fails when the agent's copy differs, so the agent runs exactly what the signed script would have been (golden cases in
 * packages/shared/fixtures/op-patch-apply.json are checked on both sides).
 */

export const PATCH_APPLY_KINDS = ["all", "except-engine", "one", "phased"] as const;
export type PatchApplyKind = (typeof PATCH_APPLY_KINDS)[number];
export interface PatchApplySpec {
  kind: PatchApplyKind;
  /** The package, for `one` and `phased` only. */
  pkg?: string;
}

/** The package manager's script for an apply of this kind (validates the package name). */
export function patchApplyInner(s: PatchApplySpec): string {
  switch (s.kind) {
    case "all":
      return buildUpgradeAllScript();
    case "except-engine":
      return buildUpgradeExceptEngineScript();
    case "one":
      return buildUpgradeOneScript(s.pkg ?? "");
    case "phased":
      return buildInstallPhasedScript(s.pkg ?? "");
  }
}

/** What the inline-mode engine refusal guards (a phased package is one package). */
export function patchApplyGuard(s: PatchApplySpec): PatchGuard {
  return s.kind === "all" ? { kind: "all" } : s.kind === "except-engine" ? { kind: "except-engine" } : { kind: "one", pkg: s.pkg ?? "" };
}

export interface PatchApplyRun {
  id: string;
  /** The unit's hard cap (seconds). */
  unitSec: number;
  /** Complete log lines the hub already has (the resume point). */
  lines: number;
  /** The helper's own deadline for this attach (seconds) and its kill grace. */
  remainSec: number;
  killSec: number;
}

/** The signed script of one apply attach: exactly what the agent's `patch.apply` builds from the same arguments. */
export function patchApplyScript(s: PatchApplySpec, r: PatchApplyRun): string {
  return wrapHostExec(buildPatchRunScript(patchApplyInner(s), { id: r.id, deadlineSec: r.unitSec, lines: r.lines, guard: patchApplyGuard(s) }), {
    deadlineSec: r.remainSec,
    killSec: r.killSec,
  });
}

/**
 * The version of a hub-made script an agent carries: the first 12 hex of its SHA-256, as the agent advertises it (`opv:<op>:<hash>`,
 * agent/internal/opcatalog TemplateVersions). The hub sends `patch.apply` / `patch.check` only to an agent that carries exactly what the hub's
 * builders make NOW; an agent built before a builder changed gets the signed script.
 */
export const shortSha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
let applyVersion: string | null = null;
/** The version of the templates file (the exact bytes the agent embeds: patch-apply.json). */
export function patchApplyVersion(): string {
  applyVersion ??= shortSha(JSON.stringify(patchApplyTemplates(), null, 2) + "\n");
  return applyVersion;
}
/** The feature an agent advertises for one version of a carried script. */
export const opVersionFeature = (op: string, version: string): string => `opv:${op}:${version}`;

/** The ranges the agent's `patch.apply` accepts (agent/internal/opcatalog/patch.go); a run outside them goes as the signed script. */
export function patchApplyOpFits(r: PatchApplyRun): boolean {
  const int = (n: number, lo: number, hi: number) => Number.isInteger(n) && n >= lo && n <= hi;
  return /^[a-f0-9]{8,32}$/.test(r.id) && int(r.unitSec, 1, 86400) && int(r.lines, 0, 1_000_000_000) && int(r.remainSec, 1, 90000) && int(r.killSec, 1, 300);
}

/** The operation's arguments (strings, as the signed frame carries them). */
export function patchApplyArgs(s: PatchApplySpec, r: PatchApplyRun): Record<string, string> {
  return {
    kind: s.kind,
    ...(s.kind === "one" || s.kind === "phased" ? { pkg: s.pkg ?? "" } : {}),
    id: r.id,
    unitSec: String(Math.trunc(r.unitSec)),
    lines: String(Math.trunc(r.lines)),
    remainSec: String(Math.trunc(r.remainSec)),
    killSec: String(Math.trunc(r.killSec)),
  };
}

// ── the templates the agent carries ──────────────────────────────────────────────────────────────────────────────

/** Placeholders of the templates: none of them can occur in a real value (a package name, a hex id, a number or base64 never holds `@`). */
export const PATCH_APPLY_TOKENS = {
  pkg: "@@PKG@@",
  id: "@@ID@@",
  deadline: "@@DEADLINE@@",
  lines: "@@LINES@@",
  innerB64: "@@INNER_B64@@",
  runnerB64: "@@RUNNER_B64@@",
  payloadB64: "@@PAYLOAD_B64@@",
  remain: "@@REMAIN@@",
  kill: "@@KILL@@",
} as const;

export interface PatchApplyTemplates {
  /** What every host-exec payload starts with. */
  prelude: string;
  /** The package manager's script, per kind. */
  inner: Record<PatchApplyKind, string>;
  /** The unit's runner. */
  runner: string;
  /** The run script, per guard (`one` serves `phased` too). */
  run: Record<"all" | "except-engine" | "one", string>;
  /** The host-exec wrapper. */
  wrap: string;
}

// Valid values that cannot occur in the builders' own text: each is generated in and then replaced by its token.
const S = { pkg: "tugrasentinelpkgq", id: "fedcba9876543210fedcba98", deadline: 987654321, lines: 876543210, inner: "TUGRA_SENTINEL_INNER_SCRIPT", run: "TUGRA_SENTINEL_RUN_SCRIPT", remain: 765432109, kill: 654321098 };
const b64 = (t: string): string => Buffer.from(t, "utf8").toString("base64");

/** Replace exactly-once-or-more occurrences, failing when a sentinel is missing (the builders changed shape: regenerate and look). */
function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`patch.apply template: ${from} not found`);
  return text.split(from).join(to);
}

/** The templates, generated from the real builders. */
export function patchApplyTemplates(): PatchApplyTemplates {
  const T = PATCH_APPLY_TOKENS;
  const inner = {
    all: buildUpgradeAllScript(),
    "except-engine": buildUpgradeExceptEngineScript(),
    one: swap(buildUpgradeOneScript(S.pkg), S.pkg, T.pkg),
    phased: swap(buildInstallPhasedScript(S.pkg), S.pkg, T.pkg),
  };
  const runnerText = patchRunnerScript(S.id, S.deadline);
  const runner = swap(swap(runnerText, S.id, T.id), String(S.deadline), T.deadline);
  const runOf = (guard: PatchGuard): string => {
    let t = buildPatchRunScript(S.inner, { id: S.id, deadlineSec: S.deadline, lines: S.lines, guard });
    t = swap(t, b64(S.inner), T.innerB64);
    t = swap(t, b64(runnerText), T.runnerB64);
    t = swap(t, S.id, T.id);
    t = swap(t, String(S.deadline), T.deadline);
    t = swap(t, String(S.lines), T.lines);
    if (guard.kind === "one") t = swap(t, S.pkg, T.pkg);
    return t;
  };
  let wrap = wrapHostExec(S.run, { deadlineSec: S.remain, killSec: S.kill });
  wrap = swap(wrap, b64(HOST_EXEC_PRELUDE + S.run), T.payloadB64);
  wrap = swap(wrap, String(S.remain), T.remain);
  wrap = swap(wrap, String(S.kill), T.kill);
  return { prelude: HOST_EXEC_PRELUDE, inner, runner, run: { all: runOf({ kind: "all" }), "except-engine": runOf({ kind: "except-engine" }), one: runOf({ kind: "one", pkg: S.pkg }) }, wrap };
}
