import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { onHostNetwork } from "../common/host-exec";
import { PROXY_DYNAMIC_DIR } from "../deploy/panel-router";
import { buildNewCertCheckScript, isNewLetsEncryptCert, parseNewCertCheck } from "../coolify-inplace/inplace-scripts";

/**
 * After a move, the new server's proxy asks Let's Encrypt for each domain once, at the switch. When the DNS is repointed by hand later
 * (or a moment after), that one order fails and Traefik does not ask again until its configuration changes: the domain keeps Traefik's
 * default certificate (İşBul, 3 Dec 2026: fixed only by restarting the app). For a day after a move, every 15 minutes, the certificate the
 * new server actually serves for each of the app's domains is read; a domain without a Let's Encrypt one gets the proxy a nudge (an empty
 * file written to and removed from its dynamic directory, which makes it look again at hosts it has no certificate for). 4 tries an hour
 * stays under Let's Encrypt's failed-validation limit (5 per hour per name). Nothing else is changed.
 */
export const FOLLOW_MS = 24 * 3600 * 1000;
export const TICK_MS = 15 * 60 * 1000;
const CMD_TIMEOUT_MS = 30_000;
const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The proxy looks again at hosts it has no certificate for: an empty file (no route, no certificate) written and removed. */
export function buildAcmeNudgeScript(): string {
  return [`N='${PROXY_DYNAMIC_DIR}/tugra-acme-retry.yml'`, `printf 'http: {}\\n' > "$N" 2>/dev/null && sleep 2 && rm -f "$N"`, "echo TUGRA_ACME_NUDGED", ""].join("\n");
}

/** The public hostnames an app serves (primary, www/root redirect pair, extras, domain rows), lower-case, valid names only. */
export function hostsOfApp(a: { domain: string | null; extraDomains: string[]; domainRedirect: string | null; domains: Array<{ hostname: string }> }): string[] {
  const out = new Set<string>();
  const add = (h: string | null | undefined) => {
    const v = (h ?? "").trim().toLowerCase();
    if (HOST_RE.test(v)) out.add(v);
  };
  add(a.domain);
  if (a.domain && a.domainRedirect) {
    const bare = a.domain.replace(/^www\./i, "");
    add(bare);
    add(`www.${bare}`);
  }
  for (const h of a.extraDomains) add(h);
  for (const d of a.domains) add(d.hostname);
  return [...out].sort();
}

export type FollowOutcome = "ok" | "nudged" | "unreadable" | "skipped";

@Injectable()
export class MoveCertFollowup implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MoveCertFollowup.name);
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return;
    this.timer = setInterval(() => void this.tick().catch((e: unknown) => this.logger.warn(`cert follow-up failed: ${e instanceof Error ? e.message : String(e)}`)), TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass (the timer, and tests): per target server, what was done. */
  async tick(now = new Date()): Promise<Record<string, FollowOutcome>> {
    const moves = await this.prisma.appMove.findMany({
      where: { phase: "COMPLETED", finishedAt: { gt: new Date(now.getTime() - FOLLOW_MS) } },
      select: { appId: true, targetServerId: true },
    });
    const byServer = new Map<string, Set<string>>();
    for (const m of moves) byServer.set(m.targetServerId, new Set([...(byServer.get(m.targetServerId) ?? []), m.appId]));
    const out: Record<string, FollowOutcome> = {};
    for (const [serverId, appIds] of byServer) {
      if (!this.agentWs.isOnline(serverId)) {
        out[serverId] = "skipped";
        continue;
      }
      // still on that server, and on Let's Encrypt (an uploaded certificate is the owner's, a DNS-01 one is issued another way)
      const apps = await this.prisma.application.findMany({
        where: { id: { in: [...appIds] }, serverId, clusterId: null, certPem: null, dnsChallenge: false },
        select: { domain: true, extraDomains: true, domainRedirect: true, domains: { select: { hostname: true } } },
      });
      const hosts = [...new Set(apps.flatMap(hostsOfApp))];
      if (hosts.length === 0) {
        out[serverId] = "ok";
        continue;
      }
      let missing = false;
      let unreadable = false;
      for (const h of hosts) {
        const served = await this.send(serverId, onHostNetwork(buildNewCertCheckScript(h), { deadlineSec: 25 })).then((o) => (o === null ? null : parseNewCertCheck(o, h)));
        if (!served || served.state === "noopenssl") unreadable = true;
        else if (!isNewLetsEncryptCert(served, null)) missing = true;
      }
      if (missing) {
        // /etc/tugra is the agent's own mount: the file lands in the proxy's dynamic directory without leaving the agent container
        const r = await this.send(serverId, buildAcmeNudgeScript());
        out[serverId] = r?.includes("TUGRA_ACME_NUDGED") ? "nudged" : "unreadable";
        if (out[serverId] === "nudged") this.logger.log(`asked the proxy on ${serverId} again for a certificate (a moved domain serves none yet)`);
      } else out[serverId] = unreadable ? "unreadable" : "ok";
    }
    return out;
  }

  private async send(serverId: string, script: string): Promise<string | null> {
    try {
      const r = await this.agentWs.sendCommand(serverId, script, "deploy", CMD_TIMEOUT_MS);
      return r.output ?? "";
    } catch {
      return null;
    }
  }
}
