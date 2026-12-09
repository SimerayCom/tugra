import { base, fields, num, s, type EventTemplate } from "../event";

/** move_archive_expiring — the safety copy a move kept (the stopped original volumes, the set-aside databases) is removed soon. ctx: kind
 *  ("app" | "project"), name, archiveUntil (ISO), hours (time left), appId | projectId. Names and dates only. */
export const moveArchiveTemplate: EventTemplate = {
  render(ev, env) {
    const c = ev.ctx;
    const kind = s(c, "kind") === "project" ? "project" : "app";
    const name = s(c, "name") || s(c, kind === "project" ? "projectId" : "appId");
    const until = s(c, "archiveUntil").slice(0, 10);
    const hours = num(c, "hours");
    const id = s(c, kind === "project" ? "projectId" : "appId");
    return base(ev, {
      level: "warning",
      title: env.t("moveArchive.title", { name }),
      summary: env.t("moveArchive.summary", { name, until }),
      fields: fields([
        { label: env.t("moveArchive.field.kind"), value: env.t(`moveArchive.kind.${kind}`), inline: true },
        { label: env.t("moveArchive.field.until"), value: until, inline: true },
        { label: env.t("moveArchive.field.hours"), value: hours ? env.t("moveArchive.hours", { hours }) : "", inline: true },
      ]),
      links: id ? [{ label: env.t(kind === "project" ? "moveArchive.link.openProject" : "moveArchive.link.openApp"), url: `${env.webBaseUrl}/${kind === "project" ? "projects" : "apps"}/${id}` }] : [],
    });
  },
};
