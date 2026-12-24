import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { CryptoService } from "../crypto/crypto.service";
import { TemplateCatalogService } from "../catalog/template-catalog.service";
import { composeProject, composeDir } from "../deploy/compose-script";
import { evaluateEffectiveCompose, isTrustedTemplateCompose } from "../deploy/compose-effective";
import { collectTemplateExceptions } from "../deploy/compose-safety";
import { assertSafeDockerOptions } from "../deploy/docker-options-safety";
import type { Violation } from "../deploy/compose-policy-rules";
import { appNetworkNames } from "../applications/network-grants";
import { loadProjectCtx } from "../common/resource-project";

export type AppPolicyStatus = "compliant" | "needs_change" | "critical" | "unverifiable";

export interface AppPolicyReport {
  appId: string;
  name: string;
  teamId: string;
  serverId: string;
  source: string;
  /** Predates the policy: its next deploy is judged under the exception / grace rules. */
  legacy: boolean;
  status: AppPolicyStatus;
  violations: Violation[];
  notes: string[];
  /** Active admin exceptions for this app (rules + visible expiry). */
  exceptions: { id: string; rules: string[]; expiresAt: string; reason: string }[];
}

export interface PolicyImpactReport {
  generatedAt: string;
  graceEndsAt: string | null;
  summary: { apps: number; compliant: number; needsChange: number; critical: number; unverifiable: number; legacy: number };
  apps: AppPolicyReport[];
}

/**
 * READ-ONLY impact analysis of the compose / tenant-isolation policy against what already exists. It reads database rows and the
 * stored compose text; it writes NOTHING and contacts NO agent. A git compose (rendered on the agent at deploy) and an adopted
 * stack (host files) cannot be judged offline and are reported as `unverifiable` rather than guessed at.
 */
@Injectable()
export class PolicyImpactService {
  private readonly logger = new Logger(PolicyImpactService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly catalog: TemplateCatalogService,
  ) {}

  async analyze(opts: { appId?: string } = {}): Promise<PolicyImpactReport> {
    const settings = await this.prisma.instanceSettings.findUnique({ where: { id: "singleton" }, select: { policyGraceEndsAt: true } });
    const apps: AppPolicyReport[] = [];
    let cursor: string | undefined;
    for (;;) {
      const rows = await this.prisma.application.findMany({
        where: opts.appId ? { id: opts.appId } : {},
        orderBy: { id: "asc" },
        take: 200,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (rows.length === 0) break;
      for (const row of rows) apps.push(await this.evaluateApp(row));
      cursor = rows[rows.length - 1].id;
      if (opts.appId || rows.length < 200) break;
    }
    const count = (s: AppPolicyStatus) => apps.filter((a) => a.status === s).length;
    return {
      generatedAt: new Date().toISOString(),
      graceEndsAt: settings?.policyGraceEndsAt?.toISOString() ?? null,
      summary: { apps: apps.length, compliant: count("compliant"), needsChange: count("needs_change"), critical: count("critical"), unverifiable: count("unverifiable"), legacy: apps.filter((a) => a.legacy).length },
      apps,
    };
  }

  /** The same evaluation for ONE app (what the deploy preflight shows). */
  async evaluateApp(row: Awaited<ReturnType<PrismaService["application"]["findFirstOrThrow"]>>): Promise<AppPolicyReport> {
    const violations: Violation[] = [];
    const notes: string[] = [];
    let unverifiable = false;

    if (row.source === "COMPOSE") {
      if (row.composeAdopt) {
        unverifiable = true;
        notes.push("adopted in place: it runs files on the server, which this offline analysis cannot read");
      } else if (row.gitUrl && row.composePath) {
        unverifiable = true;
        notes.push("git compose: it is rendered on the agent at deploy and judged then (see the deploy preflight); not evaluable offline");
      } else if (row.composeFile) {
        let env: Record<string, string> = {};
        try {
          env = row.envEnc ? (JSON.parse(this.crypto.decrypt(row.envEnc)) as Record<string, string>) : {};
        } catch {
          notes.push("the app's environment could not be read: variables were treated as unset");
        }
        const trusted = isTrustedTemplateCompose(row);
        const tpl = trusted && row.templateSlug ? this.catalog.get(row.templateSlug) : undefined;
        const nets = Array.isArray(row.composeNetworks) ? (row.composeNetworks as { network?: string }[]).map((r) => r.network).filter((n): n is string => typeof n === "string") : [];
        violations.push(
          ...evaluateEffectiveCompose(row.composeFile, env, {
            project: composeProject(row),
            dataRoot: composeDir(row),
            allowHostBinds: !!row.allowPrivilegedDockerOptions,
            allowProxyLabels: !!row.allowProxyLabels,
            hubNetworks: nets,
            exceptions: new Set(tpl ? collectTemplateExceptions(tpl.composeFile) : []),
            keptVolumeNames: row.composeKeptVolumes ?? [],
          }),
        );
        if (row.templateSlug && !trusted) notes.push("carries a template slug but its compose is not the catalog output: judged as a tenant compose");
      } else {
        notes.push("no stored compose");
      }
    } else {
      // docker run apps: the options the owner-override gate already guards, and the host folders
      try {
        assertSafeDockerOptions(row.dockerOptions, { allowProxyLabels: row.allowProxyLabels, appId: row.id }); // the owner's proxy-label grant is not a finding
      } catch (e) {
        violations.push({
          rule: "privileged",
          severity: "critical",
          field: "dockerOptions",
          message: (e as Error).message,
          fix: row.allowPrivilegedDockerOptions ? "The instance owner granted this app host-level options; remove the flags, or keep the owner override." : "Remove the privileged / host-reaching docker flags.",
        });
      }
      if (Array.isArray(row.hostMounts) && row.hostMounts.length > 0) {
        violations.push({ rule: "host-bind", severity: "critical", field: "hostMounts", message: `${row.hostMounts.length} host folder(s) outside the app's own data`, fix: "Use a named volume, or keep the host folders as an explicit, owner-reviewed exception." });
      }
    }

    violations.push(...(await this.networkViolations(row)));

    const exceptions = (
      await this.prisma.policyException.findMany({ where: { appId: row.id, revokedAt: null, expiresAt: { gt: new Date() } }, orderBy: { expiresAt: "asc" } })
    ).map((e) => ({ id: e.id, rules: e.rules, expiresAt: e.expiresAt.toISOString(), reason: e.reason }));

    const critical = violations.some((v) => v.severity === "critical");
    const status: AppPolicyStatus = critical ? "critical" : violations.length > 0 ? "needs_change" : unverifiable ? "unverifiable" : "compliant";
    return { appId: row.id, name: row.name, teamId: row.teamId, serverId: row.serverId, source: row.source, legacy: row.policyLegacy, status, violations, notes, exceptions };
  }

  /** A user network the app joins that belongs to another team or project (no identity of the owner is returned). */
  private async networkViolations(row: Awaited<ReturnType<PrismaService["application"]["findFirstOrThrow"]>>): Promise<Violation[]> {
    const names = appNetworkNames(row);
    if (names.length === 0) return [];
    const out: Violation[] = [];
    const projectId = (await loadProjectCtx(this.prisma, row.environmentId)).projectId;
    for (const name of names) {
      const grant = await this.prisma.hubNetwork.findUnique({ where: { serverId_name: { serverId: row.serverId, name } } });
      const foreignGrant = !!grant && (grant.teamId !== row.teamId || (grant.projectId !== null && grant.projectId !== projectId));
      const squatter = !grant
        ? await this.prisma.application.findFirst({
            where: { serverId: row.serverId, teamId: { not: row.teamId }, OR: [{ networks: { has: name } }, { composeNetworks: { path: [], array_contains: [{ network: name }] } }] },
            select: { id: true },
          })
        : null;
      if (foreignGrant || squatter) {
        out.push({
          rule: "foreign-network",
          severity: "critical",
          field: "networks",
          message: `the network "${name}" on this server is also used by another team or project`,
          fix: "Rename the network for this app (a name nobody else uses), or ask the other project to move off it; the first team to deploy claims a name.",
        });
      }
    }
    return out;
  }
}
