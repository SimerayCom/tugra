"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, Moon, Pencil, SlidersHorizontal, Trash2, X } from "lucide-react";
import { api } from "../../../lib/api";
import { useTeamScope } from "../../../components/team-scope";
import { scopeByTeam, defaultTeamId } from "../../../lib/team-scope";
import { IconBtn } from "../../../components/icon-btn";
import { useConfirm } from "../../../components/confirm";
import { useToast } from "../../../components/toast";
import { useT } from "../../../i18n/provider";
import { Button } from "@/components/shadcn/button";
import { cn } from "@/lib/cn";
import { Badge, Btn, Card, EmptyState, Spinner } from "../../../components/ui";
import { ErrorState } from "../../../components/error-state";
import { Field, Select, TextInput } from "../../../components/form";
import { TeamPicker } from "../../../components/team-picker";
import { DeliveryHistory } from "./delivery-history";
import { ChannelRoutingPanel, RoutingEditor, type RoutingVocab } from "./routing-editor";
import { ChannelPolicyPanel } from "./policy-panel";
import { DigestCard } from "./digest-card";
import { UrlSetup } from "./url-setup";
import { policyBadges } from "../../../lib/notification-policy";
import { parseTopics, toggleIn, type RoutingDraft } from "../../../lib/notification-routing";
import { PageTitle } from "../../../components/page-header";
import { CheckInput } from "@/components/native-controls";

const TYPES = [
  "smtp", "webhook", "discord", "slack", "telegram", "ntfy", "gotify", "pushover", "teams", "mattermost", "lark", "resend",
  "matrix", "googlechat", "rocketchat", "pagerduty", "opsgenie", "zulip", "bark", "signal", "sms", "push",
];

// config fields per channel type (key → i18n label key f_<key>). Webhook `headers` are handled by a
// dedicated key/value editor, not this flat list.
const FIELDS: Record<string, string[]> = {
  smtp: ["host", "port", "user", "pass", "from", "to"],
  webhook: ["url", "signingSecret"],
  discord: ["webhookUrl"],
  slack: ["webhookUrl"],
  telegram: ["botToken", "chatId", "messageThreadId"],
  ntfy: ["server", "topic", "priority", "accessToken"],
  gotify: ["server", "token", "priority"],
  pushover: ["token", "userKey", "priority", "retry", "expire"],
  teams: ["webhookUrl"],
  mattermost: ["webhookUrl"],
  lark: ["webhookUrl"],
  resend: ["apiKey", "from", "to"],
  matrix: ["homeserver", "roomId", "accessToken", "user", "password"],
  googlechat: ["webhookUrl"],
  rocketchat: ["webhookUrl"],
  pagerduty: ["routingKey", "region"],
  opsgenie: ["apiKey", "region"],
  zulip: ["server", "email", "apiKey", "stream", "topic"],
  bark: ["server", "deviceKey", "group"],
  signal: ["server", "number", "recipients", "accessToken"],
  sms: ["accountSid", "authToken", "from", "to"],
  push: [], // no settings: the recipient is you, and the devices are managed in Settings
};
const SECRET_FIELDS = new Set(["pass", "password", "token", "botToken", "userKey", "apiKey", "signingSecret", "accessToken", "routingKey", "authToken", "deviceKey"]);
const NEW_TYPES = new Set(["matrix", "googlechat", "rocketchat", "pagerduty", "opsgenie", "zulip", "bark", "signal", "sms"]);
// Fields with a fixed set of choices (rendered as a select; empty = the service default).
const SELECT_FIELDS: Record<string, string[]> = { region: ["us", "eu"] };
// Rendered with <input type="number"> (UX only — the value is still submitted as a string; the backend's
// numCfg treats "" as undefined, so empty numeric fields are simply dropped, never coerced to 0).
const NUMBER_FIELDS = new Set(["port", "priority", "retry", "expire", "messageThreadId"]);
// Optional inline guidance under a field.
const FIELD_HINTS: Record<string, string> = {
  signingSecret: "hint_signingSecret",
  retry: "hint_retryExpire",
  expire: "hint_retryExpire",
  roomId: "hint_roomId",
  user: "hint_matrixUser",
  recipients: "hint_recipients",
  number: "hint_number",
};
// A few fields mean something different per service; these win over the plain field key.
const FIELD_LABEL: Record<string, string> = { "sms.from": "f_smsFrom", "sms.to": "f_smsTo" };
// The subscribable event ids come from the backend (GET /channels/events) so the UI never drifts from
// the enum. EVENT_LABEL maps each id → an i18n key (unknown ids fall back to the raw id).
const EVENT_LABEL: Record<string, string> = {
  deploy_success: "eventDeploySuccess",
  deploy_failed: "eventDeployFailed",
  deploy_rolled_back: "eventDeployRolledBack",
  deploy_waiting: "eventDeployWaiting",
  deploy_stopped: "eventDeployStopped",
  server_offline: "eventServerOffline",
  hub_outage: "eventHubOutage",
  server_online: "eventServerOnline",
  swarm_degraded: "eventSwarmDegraded",
  ssl_expiring: "eventSslExpiring",
  token_expiring: "eventTokenExpiring",
  backup_failed: "eventBackupFailed",
  backup_success: "eventBackupSuccess",
  backup_missing: "eventBackupMissing",
  backup_recovered: "eventBackupRecovered",
  backup_restore_failed: "eventBackupRestoreFailed",
  verify_missing: "eventVerifyMissing",
  verify_recovered: "eventVerifyRecovered",
  volume_backup_success: "eventVolumeBackupSuccess",
  volume_backup_failed: "eventVolumeBackupFailed",
  scheduled_task_success: "eventScheduledTaskSuccess",
  scheduled_task_failed: "eventScheduledTaskFailed",
  docker_cleanup_success: "eventDockerCleanupSuccess",
  docker_cleanup_failed: "eventDockerCleanupFailed",
  container_crashed: "eventContainerCrashed",
  container_oom: "eventContainerOom",
  container_unhealthy: "eventContainerUnhealthy",
  container_mem_pressure: "eventContainerMemPressure",
  coolify_start_blocked: "eventCoolifyStartBlocked",
  rollout_halted: "eventRolloutHalted",
  rollout_completed: "eventRolloutCompleted",
  rollout_rolled_back: "eventRolloutRolledBack",
  rollout_rollback_failed: "eventRolloutRollbackFailed",
  image_update_available: "eventImageUpdateAvailable",
  agent_rollout_halted: "eventAgentRolloutHalted",
  server_reboot_verified: "eventServerRebootVerified",
  server_reboot_degraded: "eventServerRebootDegraded",
  server_reboot_failed: "eventServerRebootFailed",
  app_move_completed: "eventAppMoveCompleted",
  app_move_rolled_back: "eventAppMoveRolledBack",
  app_move_failed: "eventAppMoveFailed",
  move_archive_expiring: "eventMoveArchiveExpiring",
  migration_run_waiting: "eventMigrationRunWaiting",
  migration_run_failed: "eventMigrationRunFailed",
  migration_run_stuck: "eventMigrationRunStuck",
  migration_run_completed: "eventMigrationRunCompleted",
  migration_campaign_held: "eventMigrationCampaignHeld",
  error_new: "eventErrorNew",
  error_returned: "eventErrorReturned",
  error_rising: "eventErrorRising",
};

/** A push channel starts calm: the categories worth a buzz in a pocket (server down, deploys, uptime), warnings and up. */
const PUSH_CATEGORIES = ["uptime", "deploy", "server"];
function pushDefaults(vocab: RoutingVocab): RoutingDraft {
  return { categories: vocab.categories.filter((c) => PUSH_CATEGORIES.includes(c)), minSeverity: "warning", topics: {} };
}

export default function NotificationsPage() {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const { teamId: scope } = useTeamScope();
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const { data: channels = [], isLoading, isError, refetch } = useQuery({ queryKey: ["channels"], queryFn: () => api.listChannels() });
  // Single source of truth for the event list — the backend enum, so the UI can't drift.
  const { data: eventsData } = useQuery({ queryKey: ["channelEvents"], queryFn: () => api.listChannelEvents() });
  const EVENTS = eventsData?.events ?? [];
  const vocab: RoutingVocab = { categories: eventsData?.categories ?? [], severities: eventsData?.severities ?? [] };

  // List follows the global scope (filter); create needs a concrete target team.
  const visible = scopeByTeam(channels, scope);
  const [createTeam, setCreateTeam] = useState("");
  // Prefer a team the user can write to as the create target, so a viewer-in-the
  // scoped-team but writer-elsewhere user still sees the create form.
  const preferred = defaultTeamId(scope, teams);
  const preferredWritable = teams.some((tm) => tm.id === preferred && tm.role !== "VIEWER");
  const target = createTeam || (preferredWritable ? preferred : teams.find((tm) => tm.role !== "VIEWER")?.id ?? preferred);
  const canCreate = teams.some((tm) => tm.id === target && tm.role !== "VIEWER");
  useEffect(() => setCreateTeam(""), [scope]);
  const [name, setName] = useState("");
  const [type, setType] = useState("smtp");
  const [config, setConfig] = useState<Record<string, string>>({});
  const [secure, setSecure] = useState(false);
  const [headers, setHeaders] = useState<{ key: string; value: string }[]>([]);
  // Default: every category, every severity ("one channel, all events"); individual events are optional extras.
  const [events, setEvents] = useState<string[]>([]);
  const [picked, setPicked] = useState<RoutingDraft | null>(null);
  const draft: RoutingDraft = picked ?? { categories: vocab.categories, minSeverity: "info", topics: {} };
  const [routingId, setRoutingId] = useState<string | null>(null);
  const [policyId, setPolicyId] = useState<string | null>(null);
  // "Set up" fills the per-service form; "From a URL" takes one Shoutrrr / Apprise style URL instead.
  const [mode, setMode] = useState<"form" | "url">("form");

  // Assemble the opaque config bag submitted on create: smtp keeps its `secure` toggle; webhook folds the
  // key/value editor rows into a `headers` object (empty keys dropped, omitted entirely when empty).
  const buildConfig = (): Record<string, unknown> => {
    const base: Record<string, unknown> = { ...config };
    // The newer services validate strictly, so a cleared field is left out rather than sent as "".
    if (NEW_TYPES.has(type)) for (const k of Object.keys(base)) if (base[k] === "") delete base[k];
    if (type === "smtp") base.secure = secure;
    if (type === "webhook") {
      const h: Record<string, string> = {};
      for (const r of headers) if (r.key.trim()) h[r.key.trim()] = r.value;
      if (Object.keys(h).length) base.headers = h;
    }
    return base;
  };

  const invalidate = () => qc.invalidateQueries({ queryKey: ["channels"] });
  const create = useMutation({
    mutationFn: () => {
      const { topics, invalid } = parseTopics(draft.topics, draft.categories);
      if (invalid.length) throw new Error(t("notifications.topicInvalid"));
      return api.createChannel({
        name,
        type,
        teamId: target,
        config: buildConfig(),
        eventTypes: events,
        categories: draft.categories,
        minSeverity: draft.minSeverity,
        ...(type === "telegram" && Object.keys(topics).length ? { topics } : {}),
      });
    },
    onSuccess: () => { setName(""); setConfig({}); setSecure(false); setHeaders([]); setCreateTeam(""); setEvents([]); setPicked(null); invalidate(); },
  });
  const test = useMutation({
    mutationFn: (id: string) => api.testChannel(id),
    onSuccess: (_r, id) => toast(t("notifications.testSentTo", { name: channels.find((c) => c.id === id)?.name ?? "" }), "success"),
  });
  const del = useMutation({
    mutationFn: (id: string) => api.deleteChannel(id),
    onSuccess: (_r, id) => { invalidate(); toast(t("common.deletedNamed", { name: channels.find((c) => c.id === id)?.name ?? "" }), "success"); },
  });
  const toggle = useMutation({
    mutationFn: (c: { id: string; enabled: boolean }) => api.updateChannel(c.id, { enabled: c.enabled }),
    onSuccess: invalidate,
  });
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [rName, setRName] = useState("");
  const renameCh = useMutation({
    mutationFn: (id: string) => api.updateChannel(id, { name: rName.trim() }),
    onSuccess: () => { setRenamingId(null); invalidate(); },
  });

  const setField = (k: string, v: string) => setConfig((c) => ({ ...c, [k]: v }));
  const setHeaderRow = (i: number, patch: Partial<{ key: string; value: string }>) =>
    setHeaders((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const toggleEvent = (e: string) => setEvents((es) => toggleIn(es, e));
  // One-line "what this channel gets": categories (+ level) for a routed channel, event names for a legacy one.
  const summarize = (c: { categories?: string[]; minSeverity?: string; eventTypes: string[] }) => {
    const cats = c.categories ?? [];
    const parts: string[] = [];
    if (cats.length === vocab.categories.length && cats.length > 0) parts.push(t("notifications.allAlerts"));
    else if (cats.length) parts.push(cats.map((x) => t(`notifications.category_${x}`)).join(" · "));
    if (c.eventTypes.length) parts.push(c.eventTypes.map((e) => t(`notifications.${EVENT_LABEL[e] ?? e}`)).join(" · "));
    if (c.minSeverity && c.minSeverity !== "info") parts.push(t(`notifications.severity_${c.minSeverity}`));
    return parts.length ? parts.join(" — ") : "—";
  };

  const routingNode = (
    <RoutingEditor
        idPrefix="create-route"
        vocab={vocab}
        draft={draft}
        onChange={setPicked}
        telegram={type === "telegram" && mode === "form"}
        extra={
          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 2 }}>{t("notifications.individualEvents")}</div>
            <div style={{ display: "flex", columnGap: 14, flexWrap: "wrap" }}>
              {EVENTS.map((e) => (
                <label key={e} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--c-tx2)", minHeight: 44 }}>
                  <CheckInput checked={events.includes(e)} onChange={() => toggleEvent(e)} /> {t(`notifications.${EVENT_LABEL[e] ?? e}`)}
                </label>
              ))}
            </div>
          </div>
        }
      />
  );

  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 880 }}>
      <PageTitle icon={Bell} title={t("notifications.title")} subtitle={t("notifications.subtitle")} />

      {isError && channels.length === 0 ? (
        <ErrorState onRetry={() => refetch()} />
      ) : isLoading ? (
        <Spinner />
      ) : visible.length === 0 ? (
        <Card style={{ marginBottom: 20 }}><EmptyState icon={Bell} title={t("notifications.emptyTitle")}>{t("notifications.noChannels")}</EmptyState></Card>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 24 }}>
          {visible.map((c) => (
            <Card key={c.id} style={{ padding: 14, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
              <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  {renamingId === c.id ? (
                    <form onSubmit={(e) => { e.preventDefault(); if (rName.trim()) renameCh.mutate(c.id); }} style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
                      <input value={rName} onChange={(e) => setRName(e.target.value)} autoFocus style={{ minWidth: 0, padding: "4px 8px", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", color: "var(--c-tx)", fontSize: 13, fontFamily: "inherit" }} />
                      <Btn type="submit" disabled={renameCh.isPending || !rName.trim()}>{renameCh.isPending ? "…" : t("common.save")}</Btn>
                      <Btn variant="ghost" onClick={() => setRenamingId(null)}>{t("common.cancel")}</Btn>
                    </form>
                  ) : (
                    <span style={{ fontWeight: 600, fontSize: 14 }}>{c.name}</span>
                  )}
                  <Badge tone="gold">{c.type}</Badge>
                  {c.canWrite ? (
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => toggle.mutate({ id: c.id, enabled: !c.enabled })}
                      disabled={toggle.isPending}
                      title={c.enabled ? t("notifications.disable") : t("notifications.enable")}
                      className={cn("cursor-pointer rounded-full font-bold", c.enabled ? "bg-(--c-ad) text-(--c-g) dark:bg-(--c-ad)" : "text-(--c-tx2)")}
                    >
                      {c.enabled ? t("notifications.on") : t("notifications.off")}
                    </Button>
                  ) : (
                    !c.enabled && <Badge>{t("notifications.off")}</Badge>
                  )}
                </div>
                <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 3 }}>
                  {summarize(c)}
                  {policyBadges(c.policy).map((b) => ` · ${t(`notifications.badge_${b}`)}`).join("")}
                </div>
              </div>
              {c.canWrite && (
                <>
                  <Btn variant="ghost" onClick={() => test.mutate(c.id)} loading={test.isPending && test.variables === c.id} disabled={test.isPending}>
                    {test.isPending && test.variables === c.id ? "…" : t("notifications.test")}
                  </Btn>
                  {vocab.categories.length > 0 && (
                    <IconBtn label={t("notifications.routing")} pressed={routingId === c.id} onClick={() => setRoutingId(routingId === c.id ? null : c.id)}><SlidersHorizontal size={15} /></IconBtn>
                  )}
                  <IconBtn label={t("notifications.rules")} pressed={policyId === c.id} onClick={() => setPolicyId(policyId === c.id ? null : c.id)}><Moon size={15} /></IconBtn>
                  <IconBtn label={t("notifications.editName")} onClick={() => { setRName(c.name); setRenamingId(renamingId === c.id ? null : c.id); }}><Pencil size={15} /></IconBtn>
                  <IconBtn label={t("notifications.delete")} danger loading={del.isPending && del.variables === c.id} onClick={async () => { if (await confirm({ body: t("common.deleteConfirm"), danger: true })) del.mutate(c.id); }}><Trash2 size={15} /></IconBtn>
                </>
              )}
              {policyId === c.id && <ChannelPolicyPanel key={`p-${c.id}`} channel={c} onClose={() => setPolicyId(null)} />}
              {routingId === c.id && <ChannelRoutingPanel key={c.id} channel={c} vocab={vocab} onClose={() => setRoutingId(null)} />}
              <DeliveryHistory channelId={c.id} />
            </Card>
          ))}
        </div>
      )}
      {test.isError && <div style={{ fontSize: 12, color: "var(--c-r)", marginBottom: 12 }}>{t("notifications.testFailed")}: {(test.error as Error).message}</div>}

      {target && <DigestCard teamId={target} channels={channels} canWrite={canCreate} />}

      {canCreate && (
      <Card style={{ padding: 16 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: "var(--c-tx3)", marginBottom: 12 }}>{t("notifications.create")}</div>
        <div role="group" aria-label={t("notifications.createMode")} style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
          <Btn variant={mode === "form" ? "primary" : "ghost"} aria-pressed={mode === "form"} onClick={() => setMode("form")}>{t("notifications.modeForm")}</Btn>
          <Btn variant={mode === "url" ? "primary" : "ghost"} aria-pressed={mode === "url"} onClick={() => setMode("url")}>{t("notifications.modeUrl")}</Btn>
        </div>
        {mode === "url" ? (
          <>
            {teams.length > 1 && (
              <div style={{ maxWidth: 320, marginBottom: 12 }}>
                <Field label={t("common.team")}>
                  <TeamPicker value={target} onChange={setCreateTeam} teams={teams} />
                </Field>
              </div>
            )}
            <UrlSetup teamId={target} routing={draft} eventTypes={events} disabled={!target} onCreated={() => { setCreateTeam(""); setPicked(null); setEvents([]); }} />
            <div style={{ marginTop: 14 }}>{routingNode}</div>
          </>
        ) : (
        <form onSubmit={(e) => { e.preventDefault(); if (name && target) create.mutate(); }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
            {teams.length > 1 && (
              <Field label={t("common.team")}>
                <TeamPicker value={target} onChange={setCreateTeam} teams={teams} />
              </Field>
            )}
            <Field label={t("notifications.channelName")} htmlFor="ch-name">
              <TextInput id="ch-name" value={name} onChange={(e) => setName(e.target.value)} required />
            </Field>
            <Field label={t("notifications.channelType")}>
              <Select value={type} onChange={(v) => { setType(v); setConfig({}); setHeaders([]); setSecure(false); setPicked(v === "push" ? pushDefaults(vocab) : null); }} options={TYPES.map((tp) => ({ value: tp, label: t(`notifications.type_${tp}`) }))} />
            </Field>
            {(FIELDS[type] ?? []).map((k) => (
              <Field key={k} label={t(`notifications.${FIELD_LABEL[`${type}.${k}`] ?? `f_${k}`}`)} hint={FIELD_HINTS[k] ? t(`notifications.${FIELD_HINTS[k]}`) : undefined}>
                {SELECT_FIELDS[k] ? (
                  <Select
                    value={config[k] ?? ""}
                    onChange={(v) => setField(k, v)}
                    options={SELECT_FIELDS[k].map((o) => ({ value: o, label: o.toUpperCase() }))}
                    placeholder={t("notifications.regionDefault")}
                  />
                ) : (
                  <TextInput
                    type={SECRET_FIELDS.has(k) ? "password" : NUMBER_FIELDS.has(k) ? "number" : "text"}
                    value={config[k] ?? ""}
                    onChange={(e) => setField(k, e.target.value)}
                  />
                )}
              </Field>
            ))}
          </div>

          {type === "push" && <p role="note" style={{ fontSize: 12, color: "var(--c-tx3)", margin: "10px 0 0" }}>{t("notifications.hint_push")}</p>}

          {type === "smtp" && (
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--c-tx2)", marginTop: 10 }}>
              <CheckInput checked={secure} onChange={(e) => setSecure(e.target.checked)} /> {t("notifications.f_secure")}
            </label>
          )}

          {type === "webhook" && (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 6 }}>{t("notifications.headers")}</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {headers.map((r, i) => (
                  <div key={i} style={{ display: "flex", gap: 6 }}>
                    <TextInput style={{ flex: "0 1 200px", minWidth: 0 }} placeholder={t("notifications.headerKey")} value={r.key} onChange={(e) => setHeaderRow(i, { key: e.target.value })} />
                    <TextInput style={{ flex: "1 1 150px", minWidth: 0 }} placeholder={t("notifications.headerValue")} value={r.value} onChange={(e) => setHeaderRow(i, { value: e.target.value })} />
                    <Btn variant="ghost" aria-label={t("common.remove")} onClick={() => setHeaders((rs) => rs.filter((_, j) => j !== i))}><X size={14} /></Btn>
                  </div>
                ))}
              </div>
              <Btn variant="ghost" style={{ marginTop: 6 }} onClick={() => setHeaders((rs) => [...rs, { key: "", value: "" }])}>
                {t("notifications.addHeader")}
              </Btn>
            </div>
          )}

          <div style={{ marginTop: 14 }}>{routingNode}</div>

          <div style={{ marginTop: 14 }}>
            <Btn type="submit" disabled={create.isPending || !name || !target}>{create.isPending ? "…" : t("notifications.add")}</Btn>
          </div>
          {create.isError && <div role="alert" style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(create.error as Error).message}</div>}
        </form>
        )}
      </Card>
      )}
    </div>
  );
}
