import { base, fields, fmtDuration, num, s, type EventTemplate } from "../event";
import type { MsgLevel } from "../rendered-message";

/** A git deploy's commit on one short line: the short id, then the first line of its message (cut). Empty when there is no commit id. */
function commitText(sha: string, message: string): string {
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return "";
  const first = (message.split(/\r?\n/)[0] ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  return first ? `${sha.slice(0, 7)} ${first}` : sha.slice(0, 7);
}

const STOP_REASONS = new Set(["tests_failed", "no_test_result", "commit_unknown", "approval_expired", "vulnerable", "not_scanned"]);

/** deploy_success | deploy_rolled_back | deploy_failed | deploy_waiting (for an approval) | deploy_stopped (by the app's gate) — one template, branches on ev.type. */
export const deployTemplate: EventTemplate = {
  render(ev, env) {
    const c = ev.ctx;
    const name = s(c, "appName");
    const failed = ev.type === "deploy_failed";
    const rolled = ev.type === "deploy_rolled_back";
    const gate = ev.type === "deploy_waiting" ? "deploy.waiting" : ev.type === "deploy_stopped" ? "deploy.stopped" : null;
    const level: MsgLevel = failed ? "failure" : rolled || gate ? "warning" : "success";
    const key = gate ?? (failed ? "deploy.failed" : rolled ? "deploy.rolledBack" : "deploy.succeeded");
    const reason = s(c, "reason");
    const appId = s(c, "appId");
    const links = [
      { label: env.t("deploy.link.openApp"), url: s(c, "url") },
      { label: env.t("deploy.link.viewInTugra"), url: appId ? `${env.webBaseUrl}/apps/${appId}${gate && s(c, "deploymentId") ? `/deployments/${s(c, "deploymentId")}` : ""}` : "" },
    ].filter((l) => l.url);
    return base(ev, {
      level,
      title: env.t(`${key}.title`, { app: name }),
      summary: env.t(`${key}.summary`, { app: name }),
      critical: failed,
      // The raw deploy log is intentionally NOT rendered here (it can carry secrets); the "View in
      // Tugra" link points at the access-controlled in-app deploy log instead.
      fields: fields([
        { label: env.t("deploy.field.reason"), value: STOP_REASONS.has(reason) ? env.t(`deploy.reason.${reason}`) : "" },
        { label: env.t("deploy.field.project"), value: s(c, "projectName"), inline: true },
        { label: env.t("deploy.field.environment"), value: s(c, "environmentName"), inline: true },
        { label: env.t("deploy.field.duration"), value: fmtDuration(num(c, "durationMs")), inline: true },
        { label: env.t("deploy.field.branch"), value: s(c, "branch"), inline: true },
        { label: env.t("deploy.field.commit"), value: commitText(s(c, "commitSha"), s(c, "commitMessage")) },
      ]),
      links,
    });
  },
};
