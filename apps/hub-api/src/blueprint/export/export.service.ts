import { ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { z } from "zod";
import { AuditService } from "../../audit/audit.service";
import { EnvMetaCorruptError } from "../../common/env-flags";
import { TeamAccessService } from "../../common/team-access.service";
import { CryptoService } from "../../crypto/crypto.service";
import { PrismaService } from "../../prisma/prisma.service";
import { readSettings } from "../../deploy-gates/settings";
import { blueprintYaml, type ExportInput, type ExportNames, type ExportProject } from "./blueprint";

export const ProjectExportSchema = z.object({
  /** The name the file is meant to have. */
  fileName: z.literal("tugra.yaml"),
  yaml: z.string(),
});
export type ProjectExport = z.infer<typeof ProjectExportSchema>;

class Unreadable extends Error {}

/** A project's settings as one file (docs/export-settings.md). It only reads; secrets are opened to know what to hide, and never leave. */
@Injectable()
export class ProjectExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
  ) {}

  /** The file. */
  async export(userId: string, projectId: string): Promise<ProjectExport> {
    const input = await this.read(userId, projectId);
    const yaml = this.readable(() => blueprintYaml(input));
    await this.audit.log({ actor: userId, action: "project.export", target: projectId });
    return { fileName: "tugra.yaml", yaml };
  }

  /**
   * Everything the file is made of, for a caller who may see it. It holds what the configuration pages of every app and database show, so it asks
   * for the permissions of both.
   */
  async read(userId: string, projectId: string): Promise<ExportInput> {
    const head = await this.prisma.project.findUnique({ where: { id: projectId }, select: { teamId: true } });
    if (!head) throw new NotFoundException("project not found");
    if (!(await this.access.teamRole(userId, head.teamId))) throw new ForbiddenException("not a member of this team");
    await this.access.requireProjectAccess(userId, head.teamId, projectId);
    await this.access.requirePermission(userId, head.teamId, "apps:config");
    await this.access.requirePermission(userId, head.teamId, "databases");

    const project: ExportProject | null = await this.prisma.project.findUnique({
      where: { id: projectId },
      include: {
        variables: true,
        environments: {
          include: {
            variables: true,
            databases: { where: { temporary: false } },
            applications: {
              where: { isPreview: false },
              include: {
                scheduledTasks: true,
                serviceDomains: true,
                databaseLinks: { include: { database: { select: { name: true, environmentId: true, credentials: true } } } },
                secretRefs: true,
                volumeBackupPolicies: true,
                observe: { select: { id: true } },
                _count: { select: { objectBackupPolicies: true, logDrains: true } },
              },
            },
          },
        },
      },
    });
    if (!project) throw new NotFoundException("project not found");
    const [{ names, teamSecrets }, teamVariables, testProfiles] = await Promise.all([
      this.used(project),
      this.prisma.sharedVariable.findMany({ where: { teamId: head.teamId }, select: { key: true, valueEnc: true, writeOnly: true } }),
      this.prisma.testProfile.count({ where: { teamId: head.teamId, projectId } }),
    ]);
    return { project, names, teamVariables, teamSecrets, testProfiles, open: (stored) => this.open(stored) };
  }

  /** Without its secrets nobody knows what to hide in the texts of a project: then there is no answer. */
  readable<T>(make: () => T): T {
    try {
      return make();
    } catch (e) {
      if (e instanceof Unreadable || e instanceof SyntaxError || e instanceof EnvMetaCorruptError) throw new ServiceUnavailableException("a stored secret of this project could not be read, and without it nobody knows what to hide: nothing was done");
      throw e;
    }
  }

  private open(stored: string): string {
    try {
      return this.crypto.decrypt(stored);
    } catch {
      throw new Unreadable();
    }
  }

  /** The names behind the ids the project uses, and the credentials stored with them, which may stand in a text of the project too. */
  private async used(project: ExportProject): Promise<{ names: ExportNames; teamSecrets: string[] }> {
    const apps = project.environments.flatMap((e) => e.applications);
    const dbs = project.environments.flatMap((e) => e.databases);
    const where = (list: Array<string | null | undefined>) => ({ id: { in: [...new Set(list.filter((x): x is string => !!x))] } });
    const select = { id: true, name: true } as const;
    const map = (rows: Array<{ id: string; name: string }>) => new Map(rows.map((r) => [r.id, r.name]));
    const [server, cluster, gitSource, registry, destination, secretStore, testProfile] = await Promise.all([
      this.prisma.server.findMany({ where: where([...apps.flatMap((a) => [a.serverId, a.buildServerId]), ...dbs.map((d) => d.serverId)]), select }),
      this.prisma.cluster.findMany({ where: where(apps.map((a) => a.clusterId)), select }),
      this.prisma.gitSource.findMany({ where: where(apps.map((a) => a.gitSourceId)), select: { ...select, clientSecretEnc: true, privateKeyEnc: true, webhookSecretEnc: true, tokenEnc: true } }),
      this.prisma.registry.findMany({ where: where(apps.map((a) => a.registryId)), select: { ...select, passwordEnc: true } }),
      this.prisma.backupDestination.findMany({
        where: where([...apps.map((a) => a.volumeBackupDestinationId), ...dbs.map((d) => d.backupDestinationId)]),
        select: { ...select, s3AccessKey: true, s3SecretKey: true, encryptionKey: true, sftpPassword: true, sftpPrivateKey: true },
      }),
      this.prisma.secretProvider.findMany({ where: where(apps.flatMap((a) => a.secretRefs.map((r) => r.providerId))), select: { ...select, tokenEnc: true } }),
      this.prisma.testProfile.findMany({ where: where(apps.map((a) => readSettings(a.deployGate)?.testProfileId)), select }),
    ]);
    const teamSecrets = [
      ...gitSource.flatMap((r) => [r.clientSecretEnc, r.privateKeyEnc, r.webhookSecretEnc, r.tokenEnc]),
      ...registry.map((r) => r.passwordEnc),
      ...destination.flatMap((r) => [r.s3AccessKey, r.s3SecretKey, r.encryptionKey, r.sftpPassword, r.sftpPrivateKey]),
      ...secretStore.map((r) => r.tokenEnc),
    ].filter((v): v is string => !!v);
    return { names: { server: map(server), cluster: map(cluster), gitSource: map(gitSource), registry: map(registry), destination: map(destination), secretStore: map(secretStore), testProfile: map(testProfile) }, teamSecrets };
  }
}
