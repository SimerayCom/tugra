/**
 * Template PROVENANCE: is a stored compose exactly what the hub produces from the catalog template for its slug?
 *
 * The template exceptions (a docker.sock bind, `privileged`...) belong to bytes the hub derived from the catalog, never to
 * a file a client wrote. Install mints the proof (a content hash) for the output it derived itself; this module is the other
 * half, for rows that predate the proof: it REPRODUCES the install output from the catalog template plus the inputs the
 * install persisted (the allocated host ports in `portMappings`, the app's domain / scheme, the server address) with the very
 * same transforms install uses, and a row is trusted only when the stored text is byte-identical. Anything else - an
 * override, an edit, a catalog that has moved on, an input that is gone - stays untrusted.
 */
import { inferComposeWeb } from "../deploy/compose-web";
import type { TemplateDef } from "./catalog";
import { rewriteHostPorts, substituteSelfUrls } from "./install-compose";
import { toManifest } from "./template-manifest";

export interface InstalledAppFacts {
  /** `Application.portMappings` as persisted by install. */
  portMappings: unknown;
  domain: string | null;
  https: boolean;
  /** `server.publicIp ?? server.publicIpv6 ?? null` */
  serverIp: string | null;
}

/** The compose text install derives from `tpl` for these inputs (no override), or null when an input cannot be recovered. */
export function reproduceTemplateCompose(tpl: TemplateDef, facts: InstalledAppFacts): string | null {
  const manifest = toManifest(tpl);
  const exposures = manifest.exposure ?? [];
  const mounts = manifest.mounts ?? [];
  const stored = Array.isArray(facts.portMappings) ? (facts.portMappings as { serviceName?: string; containerPort?: number; hostPort?: number }[]) : [];
  const allocated: number[] = [];
  for (const e of exposures) {
    const m = stored.find((p) => p.serviceName === e.serviceName && p.containerPort === e.containerPort);
    if (!m || typeof m.hostPort !== "number") return null;
    allocated.push(m.hostPort);
  }
  const { compose, portMappings, mounts: rewrittenMounts } = rewriteHostPorts(manifest.composeFile, exposures, allocated, mounts);
  const web = tpl.web ?? inferComposeWeb(compose);
  return substituteSelfUrls(compose, portMappings, { domain: facts.domain, https: facts.https, serverIp: facts.serverIp, web }, rewrittenMounts).compose;
}
