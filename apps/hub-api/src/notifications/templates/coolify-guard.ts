import { base, clamp, fields, s, type EventTemplate } from "../event";

/**
 * coolify_start_blocked: Coolify started a container of a resource that was moved to Tugra in place (a git push deploy, a Start or Redeploy
 * in Coolify), and the guard on the server stopped it at once so the data never has two writers. Critical: someone or something in Coolify
 * is still acting on a moved resource. Names only.
 */
export const coolifyGuardTemplate: EventTemplate = {
  render(ev, env) {
    const c = ev.ctx;
    const server = s(c, "serverName");
    const names = s(c, "names");
    const serverId = s(c, "serverId");
    return base(ev, {
      level: "failure",
      critical: true,
      title: env.t("coolifyGuard.title", { server: clamp(server, 120) }),
      summary: env.t("coolifyGuard.summary", { server: clamp(server, 120), names: clamp(names, 300) }),
      fields: fields([
        { label: env.t("coolifyGuard.field.server"), value: clamp(server, 200), inline: true },
        { label: env.t("coolifyGuard.field.containers"), value: clamp(names, 500) },
      ]),
      links: serverId ? [{ label: env.t("coolifyGuard.link.openServer"), url: `${env.webBaseUrl}/servers/${serverId}` }] : [],
    });
  },
};
