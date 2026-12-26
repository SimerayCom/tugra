import type { Application } from "@prisma/client";
import { appVersion } from "@tugra/shared";
import { z } from "zod";
import { STOP_SETTINGS, UNREAD_WHY, type StopSetting } from "./next-deploy-dto";
import type { PrismaService } from "../prisma/prisma.service";
import type { CryptoService } from "../crypto/crypto.service";
import type { TemplateCatalogService } from "../catalog/template-catalog.service";
import { assertHostFoldersApart, assertNoProxyNetworkAddress, assertStoredCustomLabels } from "../applications/stored-app-rules";
import { loadPolicyStance } from "../applications/policy-stance";
import { appNetworkNames } from "../applications/network-grants";
import { evaluateEffectiveCompose, isTrustedTemplateCompose } from "../deploy/compose-effective";
import { decideViolations, type Violation } from "../deploy/compose-policy-rules";
import { collectTemplateExceptions } from "../deploy/compose-safety";
import { composeDir, composeProject } from "../deploy/compose-script";
import { assertSafeDockerOptions } from "../deploy/docker-options-safety";
import { isSshGitUrl } from "../deploy/deploy-script";
import { foreignOwnedImage } from "../deploy/owned-image";
import { loadForeignRepos, ownVariables } from "../deploy/private-images";
import { sourceCoversUrl, sourceHostRefusal } from "../git-sources/git-sources.service";
import { PolicyImpactService } from "../policy/policy-impact.service";
import { templateShellValues } from "../templates/template-shell-values";

export const StoppingAppSchema = z.object({
  appId: z.string(),
  name: z.string(),
  serverId: z.string(),
  setting: z.enum(STOP_SETTINGS),
  reason: z.string(),
  fix: z.string().nullable(),
  /** The release that runs now refuses it too: the update does not change that. */
  already: z.boolean().default(false),
});
export type StoppingApp = z.infer<typeof StoppingAppSchema>;
export const NextDeployReportSchema = z.object({
  version: z.string(),
  /** How many apps were looked at. */
  total: z.number().int().nonnegative(),
  stopping: z.array(StoppingAppSchema),
  unread: z.array(z.object({ appId: z.string(), name: z.string(), serverId: z.string(), why: z.enum(UNREAD_WHY) })),
  /** Apps left out of the two lists because the report has a size limit. */
  more: z.number().int().nonnegative().default(0),
});
export type NextDeployReport = z.infer<typeof NextDeployReportSchema>;

const TEXT_MAX = 400;
const cut = (s: string) => (s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX - 1)}…` : s);

export interface NextDeployDeps {
  prisma: PrismaService;
  crypto: CryptoService;
  catalog: TemplateCatalogService;
}

/** The names a compose text refers to without a default and that `env` does not hold: a database link, a secret store, or nothing at all. */
function openReferences(compose: string, env: Record<string, string>): string[] {
  const names = new Set<string>();
  for (const m of compose.matchAll(/(\$+)\{?([A-Za-z_][A-Za-z0-9_]*)(:?[-+])?/g)) if (m[1].length % 2 === 1 && !m[3] && !(m[2] in env)) names.add(m[2]);
  return [...names];
}

/**
 * The apps whose next deploy THIS release refuses because of what is stored for them, by the functions the deploy itself uses. Reads rows
 * only: nothing is written and no server is asked. What a deploy finds out on the server (a compose file in a repository, an adopted
 * stack's own files, an image's labels, a port already taken) is not known here; the first two are listed as unread, never as fine.
 * `only`: these apps instead of all.
 */
export async function nextDeployReport(d: NextDeployDeps, only?: string[]): Promise<NextDeployReport> {
  const impact = new PolicyImpactService(d.prisma, d.crypto, d.catalog);
  const out: NextDeployReport = { version: appVersion(), total: 0, stopping: [], unread: [], more: 0 };
  const repos = new Map<string, Promise<string[]>>();
  const foreignRepos = (environmentId: string) => {
    let r = repos.get(environmentId);
    if (!r) repos.set(environmentId, (r = loadForeignRepos(d.prisma, d.crypto, { environmentId })));
    return r;
  };
  let cursor: string | undefined;
  for (;;) {
    const rows = await d.prisma.application.findMany({ where: { status: { not: "NEW" }, ...(only ? { id: { in: only } } : {}) }, orderBy: { id: "asc" }, take: 200, ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}) });
    for (const app of rows) {
      out.total++;
      const at = { appId: app.id, name: app.name, serverId: app.serverId };
      try {
        const r = await judge(d, impact, app, await foreignRepos(app.environmentId));
        if (r && "why" in r) out.unread.push({ ...at, why: r.why });
        else if (r) out.stopping.push({ ...at, setting: r.setting, reason: cut(r.reason), fix: r.fix && cut(r.fix), already: false });
      } catch {
        out.unread.push({ ...at, why: "error" });
      }
    }
    if (rows.length < 200) break;
    cursor = rows[rows.length - 1].id;
  }
  return out;
}

type Verdict = { setting: StopSetting; reason: string; fix: string | null } | { why: (typeof UNREAD_WHY)[number] } | null;

/** The text of a refusal, or null when `check` accepts. Anything but a refusal (a database error) is thrown on. */
async function refusal(check: () => unknown): Promise<string | null> {
  try {
    await check();
    return null;
  } catch (e) {
    if ((e as { getStatus?: () => number }).getStatus?.() === 400) return (e as Error).message;
    throw e;
  }
}

async function judge(d: NextDeployDeps, impact: PolicyImpactService, app: Application, foreignImageRepos: string[]): Promise<Verdict> {
  const checks: [StopSetting, () => unknown][] = [
    ["options", () => assertSafeDockerOptions(app.dockerOptions, { allowPrivileged: app.allowPrivilegedDockerOptions, allowProxyLabels: app.allowProxyLabels, appId: app.id, foreignImageRepos })],
    ["folders", () => assertHostFoldersApart(d.prisma, app)],
    ["options", () => assertNoProxyNetworkAddress(app, app.dockerOptions)],
    ["labels", () => assertStoredCustomLabels(app)],
  ];
  for (const [setting, check] of checks) {
    const reason = await refusal(check);
    if (reason) return { setting, reason, fix: null };
  }
  if (app.source === "IMAGE" && app.image && foreignOwnedImage(app.image, app.id)) {
    return { setting: "image", reason: "the image is in a Tugra-owned local namespace (the private image of the hub or of another app)", fix: "Use an image from a registry." };
  }
  if (app.gitSourceId && app.gitUrl && !isSshGitUrl(app.gitUrl)) {
    const source = await d.prisma.gitSource.findUnique({ where: { id: app.gitSourceId }, select: { provider: true, apiUrl: true } });
    if (source && !sourceCoversUrl(source, app.gitUrl)) return { setting: "source", reason: sourceHostRefusal(source), fix: null };
  }

  const stance = await loadPolicyStance(d.prisma, app);
  const blocking = (violations: Violation[]) => decideViolations(violations, stance).blocking;
  if (!app.clusterId) {
    const [network] = blocking(await impact.networkViolations(app));
    if (network) return { setting: "networks", reason: network.message, fix: network.fix };
  }
  if (app.source !== "COMPOSE") return null;
  if (app.composeAdopt) return { why: "adopted" };
  if (app.gitUrl && app.composePath) return { why: "git_compose" };

  const compose = templateShellValues(app.composeFile ?? "");
  const env = await ownVariables(d.prisma, d.crypto, app);
  const template = app.templateSlug && isTrustedTemplateCompose(app) ? d.catalog.get(app.templateSlug) : undefined;
  const policy = {
    project: composeProject(app),
    dataRoot: composeDir(app),
    allowHostBinds: !!app.allowPrivilegedDockerOptions,
    allowProxyLabels: !!app.allowProxyLabels,
    hubNetworks: appNetworkNames(app),
    exceptions: new Set(template ? collectTemplateExceptions(template.composeFile) : []),
    keptVolumeNames: app.composeKeptVolumes ?? [],
    foreignImageRepos,
  };
  const [first] = blocking(evaluateEffectiveCompose(compose, env, policy));
  if (!first) return null;
  // refused with those values left empty: only said when it is refused whatever they turn out to be
  const open = openReferences(compose, env);
  if (open.length > 0 && blocking(evaluateEffectiveCompose(compose, { ...env, ...Object.fromEntries(open.map((n) => [n, "value"])) }, policy)).length === 0) return { why: "variables" };
  return { setting: "compose", reason: first.message, fix: first.fix };
}

/** Leave out the tail of the lists until the report's text fits (it travels in a command's output). */
export function fitReport(r: NextDeployReport, fits: (r: NextDeployReport) => boolean): NextDeployReport {
  const out: NextDeployReport = { ...r, stopping: [...r.stopping], unread: [...r.unread] };
  while (!fits(out) && out.stopping.length + out.unread.length > 0) {
    const from = out.unread.length > 0 ? out.unread : out.stopping;
    const n = Math.max(1, Math.floor(from.length / 4));
    from.splice(from.length - n, n);
    out.more += n;
  }
  return out;
}
