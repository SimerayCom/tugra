import { BadRequestException, HttpException, ServiceUnavailableException } from "@nestjs/common";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { adoptedCompose, buildContainersScript, composeProject, parseContainers } from "../deploy/compose-script";

export const INVALID_CONTAINER = "invalid container for this app";

/** The names the agent accepts for file operations without being told a compose project. */
const AGENT_OWN_NAME_RE = /^tugra_[A-Za-z0-9][A-Za-z0-9_.-]{0,126}$/;

type ComposeRow = { id: string; serverId: string; composeAdopt?: unknown };

/** A file request for this container has to carry the compose project for the agent to accept it (or to check it). */
export function needsComposeProject(app: ComposeRow, container: string): boolean {
  return !(AGENT_OWN_NAME_RE.test(container) && container.startsWith(`${composeProject(app)}-`)) && container !== composeProject({ id: app.id });
}

/**
 * The container a caller picked, proven to be THIS compose app's. The name alone proves it for Tugra's own project
 * (`tugra_<id>`, which no other stack can use) and, for a stack adopted in place, for `<project>-<adopted service>-<n>`.
 * Anything else (a `container_name:` of the compose file, a service added since adoption) must be in the app's own
 * list by compose project label.
 */
export async function resolveComposeContainer(agentWs: AgentWsServer, app: ComposeRow, picked: string): Promise<string> {
  const refuse = () => new BadRequestException(INVALID_CONTAINER);
  // The name reaches shell commands and docker argv: plain docker names only, never an option.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(picked)) throw refuse();
  const project = composeProject(app);
  const prefixed = picked.startsWith(`${project}-`);
  const adopted = adoptedCompose(app);
  if (adopted) {
    // An adopted project's name is the user's own (`shop` also prefixes `shop-admin`'s containers).
    if (prefixed && adopted.services.some((s) => s.name === picked.slice(project.length + 1).replace(/-\d+$/, ""))) return picked;
  } else if (prefixed || picked === project) return picked;
  // `tugra_` names are Tugra's alone (a compose file cannot take one), so a foreign one needs no lookup.
  if (picked.startsWith("tugra_") && !prefixed) throw refuse();
  if (!agentWs.isOnline(app.serverId)) throw new ServiceUnavailableException("agent offline");
  let names: string[];
  try {
    const r = await agentWs.sendCommand(app.serverId, buildContainersScript({ id: app.id, composeAdopt: app.composeAdopt, source: "COMPOSE" }), "deploy", 30_000);
    names = r.exitCode === 0 ? parseContainers(r.output).map((c) => c.name) : [];
  } catch (e) {
    if (e instanceof HttpException) throw e;
    throw refuse(); // membership not proven
  }
  if (!names.includes(picked)) throw refuse();
  return picked;
}
