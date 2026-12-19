import { base, clamp, fields, s, type EventTemplate } from "../event";

/** agent_rollout_halted — the automatic agent rollout stopped at a server whose agent did not take the release (it reported a
 *  failure, or it was not back on the release after the settle time). Not critical: nothing went down, the next agents wait. */
export const agentRolloutTemplate: EventTemplate = {
  render(ev, env) {
    const c = ev.ctx;
    const server = s(c, "serverName");
    const serverId = s(c, "serverId");
    const version = s(c, "version");
    const failed = s(c, "reason") === "failed";
    return base(ev, {
      level: "failure",
      title: env.t("agentRollout.halted.title", { server }),
      summary: env.t(failed ? "agentRollout.halted.summaryFailed" : "agentRollout.halted.summaryNotBack", { server, version }),
      critical: false,
      fields: fields([
        { label: env.t("agentRollout.field.version"), value: version, inline: true },
        { label: env.t("agentRollout.field.step"), value: s(c, "phase"), inline: true },
        { label: env.t("agentRollout.field.error"), value: clamp(s(c, "error")) },
      ]),
      links: serverId ? [{ label: env.t("agentRollout.link.openServer"), url: `${env.webBaseUrl}/servers/${serverId}` }] : [],
    });
  },
};
