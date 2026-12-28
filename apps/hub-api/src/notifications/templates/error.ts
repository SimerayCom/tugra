import { base, fields, num, s, type EventTemplate } from "../event";

const NEWS: Record<string, string> = { error_new: "new", error_returned: "returned", error_rising: "rising", error_resolved: "resolved" };
const KINDS = ["error", "crash", "freeze"];
/** The name of an error comes from the app, and what a visitor sends can be in it: it must not call a whole channel, nor look like a link. */
const calm = (v: string): string => v.replace(/@(?=everyone|here|channel|all\b|_?\*\*)|<(?=[!@#]|[a-z][a-z0-9+.-]*:)|\](?=\()/gi, "$&\u200b");

/**
 * error_new | error_returned | error_rising | error_resolved: an error of an app, or `many` of them in one message. Only its name and where
 * it was thrown are in it, both hidden like everywhere else; the message of the error stays in the panel.
 */
export const errorTemplate: EventTemplate = {
  render(ev, env) {
    const c = ev.ctx;
    const over = ev.type === "error_resolved";
    const news = over && s(c, "how") === "ignored" ? "ignored" : (NEWS[ev.type] ?? "new");
    const app = calm(s(c, "sourceName"));
    const error = calm(s(c, "errorTitle")) || env.t("error.unnamed");
    const many = num(c, "many");
    const kind = s(c, "errorKind");
    const words = { app, error, count: many };
    const waited = c.unacknowledgedMin == null ? "" : env.t("error.value.minutes", { n: num(c, "unacknowledgedMin") });
    const groupId = s(c, "errorGroupId");
    const sourceId = s(c, "errorSourceId");
    const url = groupId ? `/errors/${encodeURIComponent(groupId)}` : sourceId ? `/errors?source=${encodeURIComponent(sourceId)}` : "";
    const level = over ? "success" : kind === "crash" || kind === "freeze" ? "failure" : "warning";
    return base(ev, {
      level,
      title: env.t(many ? `error.${news}.manyTitle` : `error.${news}.title`, words),
      summary: env.t(many ? `error.${news}.many` : `error.${news}.summary`, words),
      critical: level === "failure",
      fields: fields([
        { label: env.t("error.field.kind"), value: !many && !over && KINDS.includes(kind) ? env.t(`error.kind.${kind}`) : "", inline: true },
        { label: env.t("error.field.where"), value: many ? "" : calm(s(c, "culprit")) },
        { label: env.t("error.field.service"), value: many ? "" : calm(s(c, "service")), inline: true },
        { label: env.t("error.field.release"), value: many || over ? "" : calm(s(c, "release")), inline: true },
        { label: env.t("error.field.today"), value: num(c, "inADay") ? String(num(c, "inADay")) : "", inline: true },
        { label: env.t("error.field.usual"), value: num(c, "inADay") ? String(Math.round(num(c, "usual"))) : "", inline: true },
        { label: env.t("error.field.among"), value: many ? calm(s(c, "errorTitles")) : "" },
        { label: env.t("error.field.unacknowledged"), value: waited, inline: true },
      ]),
      links: url ? [{ label: env.t(groupId ? "error.link.one" : "error.link.all"), url: `${env.webBaseUrl}${url}` }] : [],
    });
  },
};
