import { cloudflareReason } from "../../monitors/cloudflare";
import { base, clamp, fields, num, s, type EventTemplate } from "../event";

/** monitor_up | monitor_down | monitor_warning (a metric over its first limit, or back under it) — one template, direction from ev.type (derived from ctx.status). */
export const monitorTemplate: EventTemplate = {
  render(ev, env) {
    const c = ev.ctx;
    const name = s(c, "monitorName");
    const target = s(c, "target");
    const up = ev.type === "monitor_up";
    const monitorId = s(c, "monitorId");
    const dir = up ? "monitor.up" : "monitor.down";
    // an outage nobody acknowledged, told to a further channel
    const waited = c.unacknowledgedMin == null ? [] : [{ label: env.t("monitor.field.unacknowledged"), value: env.t("monitor.value.minutes", { n: num(c, "unacknowledgedMin") }), inline: true }];
    const link = monitorId ? [{ label: env.t("monitor.link.viewMonitor"), url: `${env.webBaseUrl}/monitors/${monitorId}` }] : [];
    if (s(c, "monitorType") === "HEARTBEAT") {
      const failed = s(c, "cause") === "job:failed";
      return base(ev, {
        level: up ? "success" : "failure",
        title: env.t(`${dir}.title`, { monitor: name }),
        summary: env.t(up ? "monitor.job.up" : failed ? "monitor.job.failed" : "monitor.job.missed", { monitor: name }),
        critical: !up,
        fields: fields([{ label: env.t("monitor.job.lastPing"), value: s(c, "lastPingAt"), inline: true }, ...waited]),
        links: link,
      });
    }
    const level = c.warnPct == null ? null : num(c, "warnPct");
    if (level !== null) {
      const metric = env.t(`monitor.warning.name_${s(c, "metric")}`);
      const key = up ? "cleared" : "over";
      return base(ev, {
        level: up ? "success" : "warning",
        title: env.t(`monitor.warning.${key}Title`, { monitor: name, metric }),
        summary: env.t(`monitor.warning.${key}`, { monitor: name, metric, used: num(c, "usedPct"), pct: level }),
        critical: false,
        fields: fields([{ label: env.t("monitor.warning.criticalAt"), value: c.thresholdPct == null ? "" : `${num(c, "thresholdPct")}%`, inline: true }]),
        links: link,
      });
    }
    const reason = up ? null : cloudflareReason(s(c, "cause"));
    return base(ev, {
      level: up ? "success" : "failure",
      title: env.t(`${dir}.title`, { monitor: name }),
      summary: env.t(`${dir}.summary`, { monitor: name, target }),
      critical: !up,
      fields: fields([
        { label: env.t("monitor.field.target"), value: target, inline: true },
        { label: env.t("monitor.field.type"), value: s(c, "monitorType"), inline: true },
        { label: env.t("monitor.field.response"), value: c.responseMs == null ? "" : env.t("monitor.value.ms", { ms: num(c, "responseMs") }), inline: true },
        { label: env.t("monitor.field.detail"), value: clamp(s(c, "resultMsg")) },
        ...waited,
        ...(reason ? [{ label: env.t("monitor.field.cloudflare"), value: env.t(`monitor.cause.${reason}`) }] : []),
      ]),
      links: link,
    });
  },
};
