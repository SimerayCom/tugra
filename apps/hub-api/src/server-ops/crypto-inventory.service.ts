import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { createPublicKey } from "node:crypto";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { parseHostExec } from "./patch-script";
import {
  buildCryptoInventoryCommand,
  keyStatus,
  parseCryptoInventory,
  sshAlgorithmStatus,
  CRYPTO_STATUSES,
  type CryptoInventoryRead,
  type SshAlgorithmKind,
} from "./crypto-inventory-script";
import type { CryptoInventory } from "./dto";

const TIMEOUT_MS = 75_000;
type Line = CryptoInventory["lines"][number];

const SSH_ITEMS: ReadonlyArray<readonly [SshAlgorithmKind, Line["item"]]> = [
  ["kexalgorithms", "ssh_kex"],
  ["hostkeyalgorithms", "ssh_host_key_algorithms"],
  ["ciphers", "ssh_ciphers"],
  ["macs", "ssh_macs"],
];

/** Which algorithms a server relies on and whether they are post-quantum. Looks only: nothing on the server is changed, nothing is stored. */
@Injectable()
export class CryptoInventoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
  ) {}

  async read(userId: string, serverId: string): Promise<CryptoInventory> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId }, select: { id: true, teamId: true, agentPublicKey: true } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "servers:ops");
    await this.audit.log({ actor: userId, action: "server.crypto_inventory.read", target: serverId });
    const r = await this.agentWs.sendCommand(serverId, buildCryptoInventoryCommand(), "patch", TIMEOUT_MS);
    const host = parseHostExec(r.output);
    if (!host.entered) {
      if (host.busy) throw new ConflictException("other work on this server's system is running — try again in a moment");
      throw new ServiceUnavailableException(`the server's host could not be reached: ${host.unavailableReason ?? "the agent could not run on the host"}`);
    }
    const read = parseCryptoInventory(r.output);
    if (!read) throw new ServiceUnavailableException("the server's algorithms could not be read");
    return describeCryptoInventory(read, identityAlgorithm(server.agentPublicKey));
  }
}

/** The type of the key the agent proves itself to the hub with; null when there is none or it cannot be read. */
export function identityAlgorithm(spkiB64: string | null): string | null {
  if (!spkiB64) return null;
  try {
    return createPublicKey({ key: Buffer.from(spkiB64, "base64"), format: "der", type: "spki" }).asymmetricKeyType ?? null;
  } catch {
    return null;
  }
}

/** OpenSSL's names for key types, as people know them. */
const KEY_NAMES: Record<string, string> = { rsaencryption: "RSA", rsassapss: "RSA-PSS", "id-ecpublickey": "ECDSA", rsa: "RSA", ecdsa: "ECDSA", ed25519: "Ed25519", ed448: "Ed448" };
const keyName = (algorithm: string): string => KEY_NAMES[algorithm.toLowerCase()] ?? algorithm;

/** One line per thing and status, so a list that mixes hybrid and classical names says which is which. */
export function describeCryptoInventory(r: CryptoInventoryRead, identity: string | null): CryptoInventory {
  const unread = (item: Line["item"]): Line => ({ item, names: [], bits: null, count: null, status: "unknown" });
  const lines: Line[] = [];
  for (const [kind, item] of SSH_ITEMS) {
    const names = r.algorithms[kind] ?? [];
    if (names.length === 0) lines.push(unread(item));
    for (const status of CRYPTO_STATUSES) {
      const these = names.filter((n) => sshAlgorithmStatus(kind, n) === status);
      if (these.length) lines.push({ item, names: these, bits: null, count: null, status });
    }
  }
  if (r.hostKeys.length === 0) lines.push(unread("ssh_host_key"));
  for (const k of r.hostKeys) lines.push({ item: "ssh_host_key", names: [keyName(k.type)], bits: k.bits, count: null, status: keyStatus(k.type) });
  if (r.acme === "unreadable") lines.push(unread("proxy_certificate"));
  for (const c of r.certificates) lines.push({ item: "proxy_certificate", names: [keyName(c.algorithm)], bits: c.bits, count: c.count, status: keyStatus(c.algorithm) });
  lines.push(identity ? { item: "agent_identity", names: [keyName(identity)], bits: null, count: null, status: keyStatus(identity) } : unread("agent_identity"));
  return { sshd: r.sshd, proxyCertificates: r.acme === "read" && r.certificates.length === 0 ? "none" : r.acme, lines };
}
