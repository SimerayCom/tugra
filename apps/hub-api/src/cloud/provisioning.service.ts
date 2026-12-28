import { BadGatewayException, BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { isIP } from "node:net";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { TeamAccessService } from "../common/team-access.service";
import { ServersService, type ServerView } from "../servers/servers.service";
import { isPublicIp } from "../common/observed-ip";
import { CloudProviderFactory } from "./providers/provider-factory.service";
import { OrderOutcomeUnknownError, type CloudServerCreateResult } from "./providers/cloud-provider.interface";
import { buildCloudInitUserData } from "./cloud-init";
import { contaboOffer, type OrderOffer } from "./contabo-catalog";
import { catalogFor } from "./provider-catalogs";
import type { ProvisionServerInput } from "./dto";

/** A second order for a server of the same name within this time is taken for a repeated click. */
const REPEATED_ORDER_MS = 10 * 60_000;

/**
 * Creates a VM on a cloud provider and lets it auto-enroll. Synchronous: the provider create call
 * returns as soon as the VM is scheduled; the VM's cloud-init installs Docker + runs the existing
 * agent installer, and the normal WS enroll flips the Server row PENDING→ONLINE. No background job.
 */
@Injectable()
export class ProvisioningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly servers: ServersService,
    private readonly providers: CloudProviderFactory,
  ) {}

  /** What a paid order can choose from, with the listed price of each plan. */
  offer(): OrderOffer {
    const offer = contaboOffer();
    if (!offer) throw new NotFoundException("no price list for this provider");
    return offer;
  }

  /** An order that starts a contract goes out only with the price the person saw, and only while that is still the listed one. */
  private confirmOrder(dto: ProvisionServerInput): void {
    const offer = this.offer();
    const plan = offer.plans.find((p) => p.value === dto.serverType);
    if (!plan) throw new BadRequestException("this server type has no listed price, so it cannot be ordered from here");
    if (!dto.order) throw new BadRequestException("this order starts a paid contract: send `order` with the price and period that GET /servers/provision/offer shows");
    if (dto.order.monthlyCents !== plan.monthlyCents || dto.order.currency !== offer.currency || dto.order.periodMonths !== offer.periodMonths) {
      throw new ConflictException("the price or period confirmed is not the listed one any more: look at it again before ordering");
    }
  }

  /** The server row exists before the order, so two clicks see each other here: at worst neither of them orders. */
  private async refuseRepeatedOrder(userId: string, dto: ProvisionServerInput, serverId: string): Promise<void> {
    const other = await this.prisma.server.findFirst({
      where: { teamId: dto.teamId, name: dto.name, provider: dto.provider, id: { not: serverId }, createdAt: { gt: new Date(Date.now() - REPEATED_ORDER_MS) } },
      select: { id: true },
    });
    if (!other) return;
    await this.discard(serverId);
    await this.audit.log({ actor: userId, action: "server.provision.failed", target: serverId, meta: { provider: dto.provider, stage: "repeated", sameNameAs: other.id } }).catch(() => undefined);
    throw new ConflictException("a server of this name was ordered a few minutes ago: look at that one first, or use another name");
  }

  /** Takes back a row made for a server that was not created, with the monitors that came with it. */
  private async discard(serverId: string): Promise<void> {
    await this.servers.removeMonitorsOf(serverId);
    await this.prisma.server.delete({ where: { id: serverId } }).catch(() => undefined);
  }

  async provision(userId: string, dto: ProvisionServerInput): Promise<ServerView> {
    await this.access.requirePermission(userId, dto.teamId, "servers:manage"); // authz FIRST

    const hubUrl = process.env.HUB_PUBLIC_URL;
    if (!hubUrl || !isPubliclyReachableUrl(hubUrl)) {
      throw new BadRequestException("set HUB_PUBLIC_URL to a publicly reachable URL before provisioning cloud servers");
    }

    const cred = await this.prisma.cloudCredential.findUnique({ where: { id: dto.cloudCredentialId } });
    if (!cred || cred.teamId !== dto.teamId) throw new NotFoundException("cloud credential not found");
    if (cred.provider !== dto.provider) throw new BadRequestException("provider does not match the cloud credential");
    // Curated keys are per-provider: validate against the credential's provider catalog.
    const catalog = catalogFor(cred.provider);
    if (!catalog) throw new BadRequestException(`provider not yet supported: ${cred.provider}`);
    if (!catalog.locations.some((l) => l.value === dto.location)) throw new BadRequestException("unknown location");
    if (!catalog.serverTypes.some((s) => s.value === dto.serverType)) throw new BadRequestException("unknown server type");
    const image = dto.image ?? catalog.defaultImage;
    if (!catalog.images.some((i) => i.value === image)) throw new BadRequestException("unknown image");
    const client = this.providers.getCreator(cred.provider); // BadRequest if the provider has no client
    const contract = cred.provider === "contabo"; // a paid order that nothing here can take back
    if (contract) this.confirmOrder(dto);
    else if (dto.order) throw new BadRequestException("`order` is not used for this provider");
    const token = this.crypto.decrypt(cred.apiTokenEnc);

    // Row FIRST — the enroll token must exist in the DB before the VM can boot and try to use it.
    // provider + cloudCredentialId are written atomically here so a later delete can destroy the VM.
    const { server, installCommand } = await this.servers.createServer(userId, dto.name, dto.teamId, hubUrl, {
      provider: cred.provider,
      cloudCredentialId: cred.id,
    });

    if (contract) await this.refuseRepeatedOrder(userId, dto, server.id);
    const ordered = contract ? { order: dto.order } : {};

    let created: CloudServerCreateResult;
    try {
      created = await client.createServer(token, {
        name: dto.name,
        location: dto.location,
        serverType: dto.serverType,
        image,
        userData: buildCloudInitUserData(installCommand), // carries only the enroll token
      });
    } catch (e) {
      if (e instanceof OrderOutcomeUnknownError) {
        // The row stays: if the server was made after all, it connects to it by itself.
        await this.audit.log({ actor: userId, action: "server.provision.unknown", target: server.id, meta: { provider: cred.provider, serverType: dto.serverType, ...ordered } }).catch(() => undefined);
        throw new BadGatewayException(`${cred.provider} gave no clear answer, and the server may have been ordered. Look in its control panel before you order again. "${dto.name}" stays in your server list and connects by itself if it was.`);
      }
      // Compensate: the provider never created a VM for this row → delete it, nothing orphaned.
      await this.discard(server.id);
      await this.audit.log({ actor: userId, action: "server.provision.failed", target: server.id, meta: { provider: cred.provider } });
      throw new BadGatewayException(providerErrorMessage(cred.provider, e));
    }

    try {
      await this.prisma.server.update({
        where: { id: server.id },
        data: { providerServerId: created.providerServerId, publicIp: created.publicIp, publicIpv6: created.publicIpv6 },
      });
    } catch {
      if (contract) {
        // Nothing here can end the contract: keep the row the server connects to, and say its number, because nothing else holds it.
        await this.audit
          .log({ actor: userId, action: "server.provision.failed", target: server.id, meta: { provider: cred.provider, providerServerId: created.providerServerId, stage: "persist", ...ordered } })
          .catch(() => undefined);
        throw new BadGatewayException(`the server was ordered (${cred.provider} number ${created.providerServerId}), but that number could not be saved. Do not order again: it connects by itself, and can then be linked by hand on its page.`);
      }
      // The VM booted (and is billing) but we couldn't record its id — without providerServerId a
      // later delete could never destroy it. Symmetric compensation: best-effort destroy the VM and
      // drop the row so nothing is orphaned. destroyServer talks straight to the provider (no DB), so
      // it still works when the DB itself is the thing that failed.
      await this.providers.get(cred.provider).destroyServer(token, created.providerServerId).catch(() => undefined);
      await this.discard(server.id);
      await this.audit
        .log({ actor: userId, action: "server.provision.failed", target: server.id, meta: { provider: cred.provider, providerServerId: created.providerServerId, stage: "persist" } })
        .catch(() => undefined);
      throw new BadGatewayException("provisioned the VM but could not record it — it was torn down; please retry");
    }
    await this.audit.log({
      actor: userId,
      action: "server.provision",
      target: server.id,
      meta: { provider: cred.provider, location: dto.location, serverType: dto.serverType, image, ...ordered },
    });
    return this.servers.getForUser(userId, server.id);
  }

  /** Best-effort VM teardown, invoked by ServersService.deleteForUser via ModuleRef. Never throws on
   *  a missing credential; a provider whose servers cannot be deleted from here (Contabo) or a provider error propagates to the caller, which wraps it in `.catch()`. */
  async destroyVm(provider: string, cloudCredentialId: string, providerServerId: string): Promise<boolean> {
    const cred = await this.prisma.cloudCredential.findUnique({ where: { id: cloudCredentialId } });
    if (!cred) return false; // credential already deleted — can't reach the provider: the VM is still there
    const token = this.crypto.decrypt(cred.apiTokenEnc);
    await this.providers.get(provider).destroyServer(token, providerServerId);
    return true;
  }
}

/** The hub must be reachable from the freshly-booted VM. Reject localhost/.local and private IPs. */
export function isPubliclyReachableUrl(raw: string): boolean {
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(bare)) return isPublicIp(bare); // an IP literal must be publicly routable
  return true; // a real DNS hostname — accepted (the hub itself never fetches this URL)
}

/** Provider error messages are response-derived + token-free (HetznerApiError guarantees this). */
function providerErrorMessage(provider: string, e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return `${provider}: could not create the server (${m})`;
}
