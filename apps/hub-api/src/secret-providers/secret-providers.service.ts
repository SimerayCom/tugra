import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { TeamAccessService } from "../common/team-access.service";
import { filterByQuery } from "../common/query-filter";
import { isSafeEnvValue } from "../common/env-key";
import { SecretStoreError } from "./store-request";
import { SecretStoresService, isSecretStoreKind, type SecretStoreKind } from "./secret-stores.service";
import type { CreateSecretProviderInput, UpdateSecretProviderInput } from "./dto";

export interface SecretProviderView {
  id: string;
  name: string;
  teamId: string;
  kind: string;
  address: string;
  lastVerifiedAt: Date | null;
  refCount: number;
  createdAt: Date;
  canWrite: boolean;
}
interface SecretProviderRow {
  id: string;
  name: string;
  teamId: string;
  kind: string;
  address: string;
  lastVerifiedAt: Date | null;
  createdAt: Date;
}

/**
 * Team-scoped external secret-store providers (mirrors DnsCredentialsService). The access token is verified
 * against the store BEFORE it is encrypted+persisted, is NEVER returned by any view, and management is gated
 * by the `integrations` team permission. SecretStoresService knows the supported kinds (HashiCorp Vault KV v2,
 * Infisical). The deploy env resolver (AppSecretRefsService) fetches referenced
 * secrets through these providers at deploy time; readOnce() hands one value to a caller inside the hub that stores it
 * encrypted. This service's own routes never answer with a secret value.
 */
@Injectable()
export class SecretProvidersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly stores: SecretStoresService,
  ) {}

  private view(r: SecretProviderRow, refCount: number, canWrite: boolean): SecretProviderView {
    // The encrypted access token is NEVER included in the outward view.
    return {
      id: r.id,
      name: r.name,
      teamId: r.teamId,
      kind: r.kind,
      address: r.address,
      lastVerifiedAt: r.lastVerifiedAt,
      refCount,
      createdAt: r.createdAt,
      canWrite,
    };
  }

  async list(userId: string, q?: string): Promise<SecretProviderView[]> {
    const perms = await this.access.permissionsByTeam(userId);
    const teamIds = [...perms.keys()];
    if (!teamIds.length) return [];
    const rows = await this.prisma.secretProvider.findMany({
      where: { teamId: { in: teamIds } },
      orderBy: { createdAt: "desc" },
      include: { _count: { select: { refs: true } } },
    });
    const views = rows.map((r) =>
      this.view(r, r._count.refs, perms.get(r.teamId)?.has("integrations") ?? false),
    );
    return filterByQuery(views, q, (c) => [c.name, c.kind, c.address]);
  }

  async create(userId: string, dto: CreateSecretProviderInput): Promise<SecretProviderView> {
    await this.access.requirePermission(userId, dto.teamId, "integrations");
    const credential = this.stores.credential(this.kind(dto.kind), dto);
    await this.verify(dto.kind, dto.address, credential); // verify BEFORE persisting anything
    const r = await this.prisma.secretProvider.create({
      data: {
        teamId: dto.teamId,
        name: dto.name,
        kind: dto.kind,
        address: dto.address,
        tokenEnc: this.crypto.encrypt(credential),
        lastVerifiedAt: new Date(),
      },
    });
    await this.audit.log({ actor: userId, action: "secret_provider.create", target: r.id, meta: { kind: dto.kind } });
    return this.view(r, 0, true);
  }

  async update(userId: string, id: string, dto: UpdateSecretProviderInput): Promise<SecretProviderView> {
    const existing = await this.prisma.secretProvider.findUnique({
      where: { id },
      include: { _count: { select: { refs: true } } },
    });
    if (!existing) throw new NotFoundException("secret provider not found");
    await this.access.requirePermission(userId, existing.teamId, "integrations");
    // Changing the store address REQUIRES re-supplying the token: the stored token must never be sent to a
    // newly-supplied (possibly attacker-controlled) address just to re-verify it — that would exfiltrate the
    // write-only token. A supplied token is verified against the effective address; the stored token is only
    // ever re-checked by `test`, against its OWN stored address.
    if (dto.address && dto.address !== existing.address && !dto.token) {
      throw new BadRequestException("re-supply the access token when changing the store address");
    }
    if (dto.clientId !== undefined && !dto.token) throw new BadRequestException("enter the client secret together with the client ID");
    const movedAddress = dto.address !== undefined && dto.address !== existing.address;
    let credential: string | undefined;
    if (dto.token) {
      const current = movedAddress || dto.clientId !== undefined || existing.kind === "vault" ? undefined : this.crypto.decrypt(existing.tokenEnc);
      credential = this.stores.credential(this.kind(existing.kind), { token: dto.token, clientId: dto.clientId }, current);
      await this.verify(existing.kind, dto.address ?? existing.address, credential);
    }
    const r = await this.prisma.secretProvider.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.address !== undefined ? { address: dto.address } : {}),
        // The token is write-only: only re-encrypt (and refresh lastVerifiedAt) when a new one is supplied.
        ...(credential !== undefined ? { tokenEnc: this.crypto.encrypt(credential), lastVerifiedAt: new Date() } : {}),
      },
    });
    await this.audit.log({ actor: userId, action: "secret_provider.update", target: id });
    return this.view(r, existing._count.refs, true);
  }

  async remove(userId: string, id: string): Promise<void> {
    const r = await this.prisma.secretProvider.findUnique({ where: { id } });
    if (!r) throw new NotFoundException("secret provider not found");
    await this.access.requirePermission(userId, r.teamId, "integrations");
    const refs = await this.prisma.secretRef.count({ where: { providerId: id } });
    if (refs > 0) {
      throw new ConflictException(`this provider is still used by ${refs} app secret${refs === 1 ? "" : "s"} — remove those first`);
    }
    await this.prisma.secretProvider.delete({ where: { id } });
    await this.audit.log({ actor: userId, action: "secret_provider.remove", target: id });
  }

  /** Re-verify the stored token still authenticates against the store. */
  async test(userId: string, id: string): Promise<{ ok: true }> {
    const r = await this.prisma.secretProvider.findUnique({ where: { id } });
    if (!r) throw new NotFoundException("secret provider not found");
    await this.access.requirePermission(userId, r.teamId, "integrations");
    await this.verify(r.kind, r.address, this.crypto.decrypt(r.tokenEnc));
    await this.prisma.secretProvider.update({ where: { id }, data: { lastVerifiedAt: new Date() } });
    await this.audit.log({ actor: userId, action: "secret_provider.test", target: id });
    return { ok: true };
  }

  /**
   * Read ONE secret now, for something of `teamId` that keeps its own encrypted copy (a new database's password). For callers inside the hub:
   * the value must never reach a log, an error or an audit entry. What the caller then shows of its copy follows the caller's own rules (a database
   * shows its password to those who may change it). Using a store is gated like managing it (`integrations`), and a store
   * of another team is 404, as for an app's binding. Every message is free of the value.
   */
  async readOnce(userId: string, teamId: string, from: { providerId: string; remoteKey: string }): Promise<{ value: string; provider: { id: string; kind: string } }> {
    const p = await this.prisma.secretProvider.findFirst({ where: { id: from.providerId, teamId } });
    if (!p) throw new NotFoundException("secret provider not found");
    await this.access.requirePermission(userId, teamId, "integrations");
    const kind = this.kind(p.kind);
    let value: string;
    try {
      const key = this.stores.locator(kind, from.remoteKey, false);
      value = await this.stores.reader(kind, p.address, this.crypto.decrypt(p.tokenEnc)).one(key);
    } catch (e) {
      const why = e instanceof SecretStoreError || e instanceof BadRequestException ? e.message : "the secret store could not be read";
      throw new BadRequestException(`could not read the secret from "${p.name}": ${why}`);
    }
    if (!value) throw new BadRequestException(`the secret in "${p.name}" is empty`);
    if (!isSafeEnvValue(value)) throw new BadRequestException(`the secret in "${p.name}" contains a line break or a NUL character`);
    return { value, provider: { id: p.id, kind } };
  }

  /** Verify a credential against its store. A rejected token → BadRequest; an unreachable store → BadRequest
   *  (the client distinguishes them internally, but both are a 400 to the caller: the credential is unusable). */
  private async verify(kind: string, address: string, token: string): Promise<void> {
    const known = this.kind(kind);
    let valid = false;
    try {
      ({ valid } = await this.stores.verify(known, address, token));
    } catch (e) {
      // The client's messages are secret-free (address/status only), so surfacing them gives a precise 400
      // ("address is not allowed" / "could not reach …") without leaking the token.
      throw new BadRequestException(e instanceof SecretStoreError || e instanceof BadRequestException ? e.message : "could not reach the secret store at the given address");
    }
    if (!valid) throw new BadRequestException(known === "infisical" ? "Infisical rejected this client ID or secret" : "the secret store rejected this token");
  }

  private kind(kind: string): SecretStoreKind {
    if (!isSecretStoreKind(kind)) throw new BadRequestException(`unsupported secret provider kind: ${kind}`);
    return kind;
  }
}
