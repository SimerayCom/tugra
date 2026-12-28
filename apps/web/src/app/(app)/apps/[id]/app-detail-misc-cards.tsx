"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { TruncatedValue } from "../../../../components/truncated-value";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CloudUpload, ExternalLink, History, Pencil, Play, Trash2, TriangleAlert, X } from "lucide-react";
import { AppLogo } from "../../../../components/app-logo";
import { appLogoProps } from "../../../../lib/app-icon";
import { useConfirm } from "../../../../components/confirm";
import { IconBtn } from "../../../../components/icon-btn";
import { IconKeyPicker } from "../../../../components/icon-key-picker";
import { Button } from "@/components/shadcn/button";
import { Modal } from "../../../../components/modal";
import { useToast } from "../../../../components/toast";
import { Badge, Btn, Card, SectionCard, Spinner, StatusPill } from "../../../../components/ui";
import { useUnsavedChanges } from "../../../../hooks/useUnsavedChanges";
import { useT } from "../../../../i18n/provider";
import { api, ApiError } from "../../../../lib/api";
import { copyText } from "../../../../lib/clipboard";
import { appStatusDisplay, appSourceSummary, deploymentColor, previewBadgeKey, previewRefLabelKey } from "../../../../lib/apps";
import { statusLabel } from "../../../../lib/status";
import { relativeTime } from "../../../../lib/fleet";
import { safeExternalUrl } from "../../../../lib/external-link";
import { cropToPngBase64 } from "../../../../lib/icon";
import { ICON_ACCEPT, svgErrorKey } from "../../../../lib/svg-icon";
import { TERMINAL_PRE_STYLE } from "../../../../lib/terminal-theme";
import { type Application, type ComposePreviewResult, type Deployment, type PrProvider, type ScheduledTask } from "../../../../lib/types";
import { linkKindText } from "./app-links-menu";
import { AUTO_COMPOSE_PATH, envField, taskRunColor } from "./app-detail-shared";
import { formatDateTime } from "../../../../lib/format-time";
import { formatFixed } from "../../../../lib/format";
import { CheckInput } from "@/components/native-controls";

/** At-a-glance summary for a non-compose app's Overview tab: the live URL plus a compact stat grid
 *  (status, source, exposure, placement, resources, port, environment, last deployment). Replaces the
 *  earlier single-line placeholder so the first tab actually tells you what the app is and how it ran. */
export function AppOverview({ app, deployments }: { app: Application; deployments: Deployment[] }) {
  const t = useT();
  const last = deployments[0] ?? null;
  const resourceParts: string[] = [];
  if (app.memoryMb) resourceParts.push(`${formatFixed(app.memoryMb, 0)} MB`);
  if (app.cpus) resourceParts.push(`${app.cpus} CPU`);
  if (app.memorySwapMb != null) resourceParts.push(app.memorySwapMb === -1 ? t("apps.ovSwapUnlimited") : t("apps.ovSwap", { n: app.memorySwapMb }));
  if (app.pidsLimit != null) resourceParts.push(app.pidsLimit === -1 ? t("apps.ovPidsUnlimited") : t("apps.ovPids", { n: app.pidsLimit }));
  const stats: { label: string; node: ReactNode }[] = [
    { label: t("apps.status"), node: <StatusPill label={statusLabel(t, appStatusDisplay(app).key)} color={appStatusDisplay(app).color} /> },
    { label: t("apps.source"), node: appSourceSummary(app) ? <TruncatedValue className="mono" value={appSourceSummary(app)} /> : "—" },
    { label: t("apps.exposeTitle"), node: t(`apps.exposeMode_${app.exposeMode}`) },
    { label: t("apps.placementTitle"), node: app.clusterId ? t("apps.ovSwarm", { n: app.replicas ?? 1 }) : t("apps.ovSingleServer") },
    { label: t("apps.ovResources"), node: resourceParts.length ? resourceParts.join(" · ") : t("apps.ovNoLimit") },
    { label: t("apps.ovPort"), node: app.containerPort != null ? String(app.containerPort) : "—" },
    { label: t("apps.ovEnv"), node: t("apps.ovEnvCount", { n: app.envCount }) },
    {
      label: t("apps.ovLastDeploy"),
      node: last ? (
        <span>
          <StatusPill label={statusLabel(t, last.status)} color={deploymentColor(last.status)} busy={last.status === "RUNNING" || last.status === "QUEUED"} />
          {" · "}
          {relativeTime(last.createdAt)}
        </span>
      ) : (
        t("apps.ovNever")
      ),
    },
  ];
  return (
    <Card style={{ padding: 16, marginBottom: 16 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", paddingBottom: 14, marginBottom: 14, borderBottom: "1px solid var(--c-bd)" }}>
        <span style={{ fontSize: 12, fontWeight: 700, color: "var(--c-tx3)" }}>{t("apps.ovLiveUrl")}</span>
        {app.links.length > 0 ? (
          <span style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {app.links.map((l, i) => {
              const href = safeExternalUrl(l.url);
              if (!href) return null;
              return (
                <span key={`${l.kind}-${i}`} style={{ display: "inline-flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
                  <a href={href} target="_blank" rel="noopener noreferrer" style={{ color: "var(--c-lapis)", fontSize: 14, wordBreak: "break-all" }}>
                    {l.url}<ExternalLink size={13} aria-hidden style={{ marginLeft: 4, verticalAlign: "middle" }} />
                  </a>
                  {l.kind !== "primary" && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{linkKindText(t, l)}</span>}
                </span>
              );
            })}
          </span>
        ) : (
          <span style={{ fontSize: 13, color: "var(--c-tx3)" }}>{t("apps.ovNotExposed")}</span>
        )}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 190px), 1fr))", gap: 14 }}>
        {stats.map((s) => (
          <div key={s.label} style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "var(--c-tx3)", marginBottom: 3 }}>{s.label}</div>
            <div style={{ fontSize: 13, color: "var(--c-tx)", minWidth: 0, overflow: "hidden" }}>{s.node}</div>
          </div>
        ))}
      </div>
      {app.canWrite && !last && <div style={{ marginTop: 14, fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.overviewHint")}</div>}
      {!app.canWrite && <div style={{ marginTop: 14, fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.readOnlyHint")}</div>}
    </Card>
  );
}

/** Upload / replace / remove the app's custom icon. Crops client-side to a 128px square PNG (falling back to
 *  smaller sides if the encoded image would exceed the server's 64KB budget) before sending. Writer-only. */
export function AppIconCard({ app, onChanged }: { app: Application; onChanged: () => void }) {
  const t = useT();
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [processing, setProcessing] = useState(false);
  const hasIcon = !!app.iconUpdatedAt;

  const save = useMutation({
    mutationFn: (data: string) => api.setAppIcon(app.id, data),
    onSuccess: () => { onChanged(); toast(t("apps.iconUploaded"), "success"); },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("apps.actionFailed"), "error"),
  });
  const pick = useMutation({
    mutationFn: (key: string | null) => api.setAppIconKey(app.id, key),
    onSuccess: () => { onChanged(); toast(t("pickers.icon.saved"), "success"); },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("pickers.icon.failed"), "error"),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteAppIcon(app.id),
    onSuccess: () => { onChanged(); toast(t("apps.iconRemoved"), "success"); },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("apps.actionFailed"), "error"),
  });

  const onPick = async (file: File) => {
    setProcessing(true);
    try {
      // Try 128px, then shrink if the PNG would blow the 64KB server cap (base64 ≈ 4/3 of the byte size).
      let data = "";
      for (const side of [128, 96, 64]) {
        data = await cropToPngBase64(file, side);
        if (data.length * 0.75 <= 64 * 1024) break;
      }
      if (data.length * 0.75 > 64 * 1024) { toast(t("apps.iconTooLarge"), "error"); return; }
      save.mutate(data);
    } catch (e) {
      toast(t(svgErrorKey(e) ?? "apps.iconReadFailed"), "error");
    } finally {
      setProcessing(false);
    }
  };

  const busy = processing || save.isPending || remove.isPending || pick.isPending;
  return (
    <SectionCard title={t("apps.iconTitle")} desc={t("apps.iconHint")}>
      <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
        <span style={{ width: 56, height: 56, borderRadius: 12, background: "var(--c-el)", border: "1px solid var(--c-bd)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
          <AppLogo {...appLogoProps(app)} size={36} />
        </span>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Btn variant="ghost" icon={CloudUpload} onClick={() => fileRef.current?.click()} disabled={busy}>
            {busy ? "…" : hasIcon ? t("apps.iconReplace") : t("apps.iconUpload")}
          </Btn>
          {hasIcon && (
            <Btn variant="ghost" icon={Trash2} onClick={() => remove.mutate()} disabled={busy}>{t("apps.iconRemove")}</Btn>
          )}
        </div>
      </div>
      <div style={{ marginTop: 16 }}>
        <IconKeyPicker value={app.iconKey ?? null} onChange={(k) => pick.mutate(k)} disabled={busy} hasUpload={hasIcon} />
      </div>
      <input
        ref={fileRef}
        type="file"
        accept={ICON_ACCEPT}
        style={{ display: "none" }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = ""; // allow re-picking the same file
          if (f) void onPick(f);
        }}
      />
    </SectionCard>
  );
}

export function ContainerPickerModal({ id, onClose, onPick }: { id: string; onClose: () => void; onPick: (name: string) => void }) {
  const t = useT();
  const { data, isLoading, isError } = useQuery({ queryKey: ["appContainers", id], queryFn: () => api.listAppContainers(id) });
  const containers = data?.containers ?? [];
  return (
    <Modal onClose={onClose} width={480} ariaLabel={t("apps.selectContainer")}>
      <div style={{ fontWeight: 700, marginBottom: 10 }}>{t("apps.selectContainer")}</div>
      {isLoading ? (
        <Spinner />
      ) : isError || containers.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--c-tx3)" }}>{t("apps.noContainers")}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {containers.map((c) => (
            <Button
              key={c.name}
              variant="ghost"
              onClick={() => onPick(c.name)}
              className="h-auto w-full cursor-pointer justify-start gap-2 border-border bg-(--c-el) px-2.5 py-2 text-left font-normal whitespace-normal dark:border-border"
            >
              <span className="mono" style={{ fontSize: 12, flex: 1 }}>{c.name}</span>
              <span style={{ fontSize: 12, color: c.state === "running" ? "var(--c-g)" : "var(--c-tx3)" }}>{c.state}</span>
            </Button>
          ))}
        </div>
      )}
    </Modal>
  );
}

/** Resolved compose preview (writer-only). Loads on click only, never automatically. The result lives ONLY in this
 *  component's state (no query cache, no storage, no URL) and is dropped on unmount. The hub redacts literal
 *  environment / build-arg values and shows `${VAR}` unresolved; the Tugra routing override is not included. */
export function ComposePreviewPanel({ id }: { id: string }) {
  const t = useT();
  const toast = useToast();
  const [state, setState] = useState<{ kind: "idle" } | { kind: "loading" } | { kind: "ok"; result: ComposePreviewResult } | { kind: "error"; message: string }>({ kind: "idle" });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const load = async () => {
    setState({ kind: "loading" });
    try {
      const result = await api.previewAppCompose(id);
      if (alive.current) setState({ kind: "ok", result });
    } catch (e) {
      if (!alive.current) return;
      let message = t("apps.composePreviewFailed");
      if (e instanceof ApiError) {
        if (e.status === 409) message = t("apps.composePreviewBusy");
        else if (e.status === 503 || e.status === 504) message = t("apps.composePreviewOffline");
        else if (/update Docker Compose/i.test(e.message)) message = t("apps.composePreviewUnsupported");
        else message = `${t("apps.composePreviewFailed")} ${e.message}`;
      }
      setState({ kind: "error", message });
    }
  };
  return (
    <SectionCard title={t("apps.composePreviewTitle")} desc={t("apps.composePreviewNote")}>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <Btn variant="ghost" onClick={() => void load()} disabled={state.kind === "loading"}>{t("apps.composePreviewButton")}</Btn>
        {state.kind === "loading" && <span role="status" style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.composePreviewLoading")}</span>}
      </div>
      {state.kind === "error" && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginTop: 8 }}>{state.message}</div>}
      {state.kind === "ok" && (
        <div style={{ marginTop: 10 }}>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", fontSize: 12, color: "var(--c-tx3)" }}>
            <span>{t("apps.composePreviewServices")}:</span>
            {state.result.services.map((svc) => (
              <Badge key={svc}>{svc}</Badge>
            ))}
            {state.result.composeFile && <span className="mono">{t("apps.composePreviewFile", { file: state.result.composeFile })}</span>}
            {state.result.redactions > 0 && <span>{t("apps.composePreviewRedactions", { count: state.result.redactions })}</span>}
            <div style={{ flex: 1 }} />
            <Btn variant="ghost" onClick={() => void copyText(state.result.resolvedCompose).then((ok) => ok && toast(t("apps.copy"), "success"))}>{t("apps.composePreviewCopy")}</Btn>
          </div>
          {state.result.warnings.length > 0 && (
            <div role="note" style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>
              <div style={{ fontWeight: 600 }}>{t("apps.composePreviewWarnings")}</div>
              <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                {state.result.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}
          <pre className="mono" tabIndex={0} aria-label={t("apps.composePreviewTitle")} style={{ margin: "8px 0 0", fontSize: 12, color: "var(--c-tx2)", whiteSpace: "pre-wrap", maxHeight: 420, overflow: "auto", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10 }}>{state.result.resolvedCompose}</pre>
        </div>
      )}
    </SectionCard>
  );
}

/** Read-only summary for a COMPOSE-from-git app: where the stack is cloned from. The compose file lives in
 *  the repo (not stored here), so there is no in-place editor — it is cloned, validated and run on deploy. */
export function GitComposeSourceCard({ app }: { app: Application }) {
  const t = useT();
  const rows: { label: string; value: string }[] = [
    { label: t("apps.gitUrl"), value: app.gitUrl ?? "—" },
    { label: t("apps.branch"), value: app.gitBranch ?? "main" },
    {
      label: t("apps.composePath"),
      value: (app.composePath ?? AUTO_COMPOSE_PATH) !== AUTO_COMPOSE_PATH ? app.composePath! : app.composeFileUsed ? `${t("apps.composePathAuto")} (${app.composeFileUsed})` : t("apps.composePathAuto"),
    },
  ];
  return (
    <>
      <SectionCard title={t("apps.composeFromGit")}>
        <div style={{ display: "grid", gap: 8 }}>
          {rows.map((r) => (
            <div key={r.label} style={{ display: "flex", gap: 12, fontSize: 13 }}>
              <span style={{ color: "var(--c-tx3)", minWidth: 120 }}>{r.label}</span>
              <span className="mono" style={{ color: "var(--c-tx)", wordBreak: "break-all" }}>{r.value}</span>
            </div>
          ))}
        </div>
        <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 10 }}>{t("apps.composePathHint")}</div>
      </SectionCard>
      {app.canWrite && <ComposePreviewPanel id={app.id} />}
    </>
  );
}

/** Summary of a compose project adopted in place: its project name, where its files live on the server, the services it
 *  ran when adopted, and what does NOT apply to it (Tugra-side env/domains), so nothing reads as silently ignored. */
export function AdoptedStackCard({ adopt, appId, canWrite = false }: { adopt: NonNullable<Application["composeAdopt"]>; appId?: string; canWrite?: boolean }) {
  const t = useT();
  const rows: { label: string; value: string }[] = [
    { label: t("apps.adoptedProject"), value: adopt.project },
    { label: t("apps.adoptedDir"), value: adopt.workingDir },
    { label: t("apps.adoptedFiles"), value: adopt.files.join(", ") },
    { label: t("apps.adoptedServices"), value: adopt.services.map((s) => s.name).join(", ") || "—" },
  ];
  return (
    <SectionCard title={t("apps.adoptedTitle")}>
      <div style={{ display: "grid", gap: 8 }}>
        {rows.map((r) => (
          <div key={r.label} style={{ display: "flex", flexWrap: "wrap", gap: "2px 12px", fontSize: 13 }}>
            <span style={{ color: "var(--c-tx3)", minWidth: 120 }}>{r.label}</span>
            <span className="mono" style={{ color: "var(--c-tx)", wordBreak: "break-all", minWidth: 0 }}>{r.value}</span>
          </div>
        ))}
      </div>
      <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 10 }}>{t("apps.adoptedHint")}</div>
      {canWrite && appId && <AdoptConversionPreview appId={appId} />}
    </SectionCard>
  );
}

/**
 * What turning this adopted project into a compose app Tugra holds would keep (the same volumes and networks), carry (variables, env files)
 * or could not (a build from a host directory, what Tugra's compose policy refuses). Read on the server on request; nothing changes.
 */
function AdoptConversionPreview({ appId }: { appId: string }) {
  const t = useT();
  const read = useMutation({ mutationFn: () => api.adoptConversionPreview(appId) });
  const p = read.data?.plan;
  const line = (label: string, value: string) => (
    <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 12px", fontSize: 12.5 }}>
      <span style={{ color: "var(--c-tx3)", minWidth: 120 }}>{label}</span>
      <span className="mono" style={{ wordBreak: "break-all", minWidth: 0 }}>{value}</span>
    </div>
  );
  return (
    <div data-testid="adopt-conversion" style={{ marginTop: 12, borderTop: "1px solid var(--c-bd)", paddingTop: 10, display: "grid", gap: 8 }}>
      <div style={{ fontSize: 12, color: "var(--c-tx2)", lineHeight: 1.5 }}>{t("apps.adoptConvertIntro")}</div>
      <div>
        <Btn onClick={() => read.mutate()} loading={read.isPending} disabled={read.isPending} style={{ minHeight: 44 }}>
          {t("apps.adoptConvertPreview")}
        </Btn>
      </div>
      {read.isError && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{(read.error as Error).message}</div>}
      {p && (
        <div style={{ display: "grid", gap: 6 }}>
          {p.blockers.length === 0 && p.policy.length === 0 ? (
            <div role="status" style={{ fontSize: 12.5, color: "var(--c-g, var(--c-tx2))" }}>{t("apps.adoptConvertClear")}</div>
          ) : (
            <ul role="alert" aria-label={t("apps.adoptConvertIssues")} style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: "var(--c-am)", lineHeight: 1.5 }}>
              {p.blockers.map((b) => (
                <li key={`b-${b.code}-${b.service ?? ""}`}>{t(`apps.adoptConvertBlocker.${b.code}`, { service: b.service ?? "" })}</li>
              ))}
              {p.policy.map((v, i) => (
                <li key={`p-${i}`}>{v.message}</li>
              ))}
            </ul>
          )}
          {line(t("apps.adoptConvertVolumes"), p.volumes.map((v) => v.name).join(", ") || "—")}
          {line(t("apps.adoptConvertNetworks"), p.networks.map((n) => n.name).join(", ") || "—")}
          {line(t("apps.adoptConvertBinds"), p.binds.map((b) => `${b.service}: ${b.source} → ${b.target}`).join(", ") || "—")}
          {line(t("apps.adoptConvertCarried"), t("apps.adoptConvertCarriedValue", { variables: p.variables.length, files: p.envFiles.length }))}
          <details>
            <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--c-tx2)" }}>{t("apps.adoptConvertFile")}</summary>
            <pre className="mono" tabIndex={0} style={{ fontSize: 12, maxHeight: 320, overflow: "auto", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10, margin: "6px 0 0" }}>{read.data?.resolvedCompose}</pre>
          </details>
        </div>
      )}
    </div>
  );
}

/** Edit a COMPOSE app's docker-compose.yml in place (writer only). Validation (safe compose) runs on
 *  save; changes apply on the next deploy, so Save persists and "Save & deploy" chains the deploy. */
/** "web 8080→80" for each port a compose file publishes on every address of the server (hub AppView.composeOpenPorts). */
export function formatComposeOpenPorts(ports: readonly { service: string; published: string; target: string }[], anyPort: string): string {
  return ports.map((p) => `${p.service} ${p.published || anyPort}→${p.target}`).join(", ");
}

/** Warns about ports a compose file publishes on every address: reached around the proxy and past the host firewall. */
export function ComposeOpenPortsNotice({ ports }: { ports: readonly { service: string; published: string; target: string }[] | undefined }) {
  const t = useT();
  if (!ports || ports.length === 0) return null;
  return (
    <div role="status" style={{ fontSize: 12, lineHeight: 1.5, color: "var(--c-tx2)", border: "1px solid var(--c-am)", borderRadius: "var(--r1)", padding: "8px 10px", marginBottom: 12 }}>
      {t("apps.composeOpenPortsWarning", { ports: formatComposeOpenPorts(ports, t("apps.composeOpenPortAny")) })}
    </div>
  );
}

/** An app older than the strict health check whose running version never passed it: its deploys go on, but nothing guards them. */
export function HealthSilentNotice({ at, onOpen }: { at: string | null | undefined; onOpen?: () => void }) {
  const t = useT();
  if (!at) return null;
  return (
    <div role="status" style={{ display: "flex", gap: 10, alignItems: "flex-start", flexWrap: "wrap", border: "1px solid var(--c-am)", borderRadius: "var(--r1)", padding: "10px 12px", marginBottom: 12 }}>
      <TriangleAlert size={16} aria-hidden style={{ color: "var(--c-am)", flexShrink: 0, marginTop: 2 }} />
      <div style={{ flex: "1 1 240px", minWidth: 0, fontSize: 13, lineHeight: 1.5 }}>
        <strong style={{ display: "block" }}>{t("apps.healthSilent.title")}</strong>
        <span style={{ color: "var(--c-tx2)" }}>{t("apps.healthSilent.body", { date: formatDateTime(at) })}</span>
      </div>
      {onOpen && <Btn variant="ghost" onClick={onOpen}>{t("apps.healthSilent.open")}</Btn>}
    </div>
  );
}

export function ComposeEditorCard({ id, composeFile, canWrite, onDeploy }: { id: string; composeFile: string; canWrite: boolean; onDeploy: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState(composeFile);
  // Re-seed if the saved file changes under us (another tab, a deploy that rewrote it).
  useEffect(() => { setText(composeFile); }, [composeFile]);
  const dirty = text !== composeFile;
  const save = useMutation({
    mutationFn: () => api.setAppComposeFile(id, text),
    onSuccess: () => { toast(t("apps.composeSaved"), "success"); return qc.invalidateQueries({ queryKey: ["app", id] }); },
    onError: (e) => toast((e as Error).message, "error"),
  });
  useUnsavedChanges(canWrite && dirty && !save.isPending);

  if (!canWrite) {
    return (
      <SectionCard title={t("apps.compose")}>
        <pre className="mono" tabIndex={0} style={{ margin: 0, fontSize: 12, color: "var(--c-tx2)", whiteSpace: "pre-wrap", maxHeight: 360, overflowY: "auto" }}>{composeFile}</pre>
      </SectionCard>
    );
  }

  return (
    <>
    <SectionCard title={t("apps.compose")} right={dirty && <span style={{ fontSize: 12, color: "var(--c-am)" }}>{t("apps.composeUnsaved")}</span>}>
      <textarea
        className="mono"
        value={text}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        aria-label={t("apps.compose")}
        style={{ width: "100%", minHeight: 300, maxHeight: 520, resize: "vertical", fontSize: 12, lineHeight: 1.5, color: "var(--c-tx)", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10, boxSizing: "border-box" }}
      />
      <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 6 }}>{t("apps.composeHint")}</div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
        <Btn variant="ghost" onClick={() => setText(composeFile)} disabled={!dirty || save.isPending}>{t("apps.composeReset")}</Btn>
        <Btn variant="ghost" onClick={() => save.mutate()} disabled={!dirty || save.isPending}>{save.isPending ? "…" : t("apps.composeSave")}</Btn>
        <Btn onClick={() => { save.mutateAsync().then(() => onDeploy()).catch(() => {}); }} disabled={save.isPending}>{t("apps.composeSaveDeploy")}</Btn>
      </div>
      {save.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 6 }}>{(save.error as Error).message}</div>}
    </SectionCard>
    <ComposePreviewPanel id={id} />
    </>
  );
}

export function TaskRunHistory({ appId, taskId }: { appId: string; taskId: string }) {
  const t = useT();
  const { data: runs = [], isLoading, isError } = useQuery({
    queryKey: ["appTaskRuns", appId, taskId],
    queryFn: () => api.listAppTaskRuns(appId, taskId),
  });
  if (isLoading) return <div style={{ paddingLeft: 24 }}><Spinner /></div>;
  if (isError) return <div style={{ paddingLeft: 24, fontSize: 12, color: "var(--c-r)" }}>{t("apps.taskRunsError")}</div>;
  if (!runs.length) return <div style={{ paddingLeft: 24, fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.taskRunsEmpty")}</div>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingLeft: 24 }}>
      {runs.map((r) => (
        <div key={r.id} style={{ display: "flex", flexDirection: "column", gap: 4, borderLeft: "2px solid var(--c-bd)", paddingLeft: 10 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 12 }}>
            <StatusPill label={t(`apps.taskStatus_${r.status}`)} color={taskRunColor(r.status)} />
            <Badge tone="muted">{r.trigger === "manual" ? t("apps.taskTriggerManual") : t("apps.taskTriggerSchedule")}</Badge>
            {r.exitCode != null && <span className="mono" style={{ color: "var(--c-tx3)" }}>{t("apps.taskExitCode")}: {r.exitCode}</span>}
            <span style={{ color: "var(--c-tx3)" }} title={formatDateTime(r.startedAt)}>{relativeTime(r.startedAt)}</span>
            {r.durationMs != null && <span style={{ color: "var(--c-tx3)" }}>{Math.round(r.durationMs / 100) / 10}s</span>}
          </div>
          {r.error && <span style={{ fontSize: 12, color: "var(--c-r)" }}>{r.error}</span>}
          {r.output && <pre className="mono" tabIndex={0} style={{ ...TERMINAL_PRE_STYLE, maxHeight: 180, fontSize: 12, margin: 0 }}>{r.output}</pre>}
        </div>
      ))}
    </div>
  );
}

export function TaskRow({ appId, task }: { appId: string; task: ScheduledTask }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const invalidate = () => qc.invalidateQueries({ queryKey: ["appTasks", appId] });
  const [editing, setEditing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [name, setName] = useState(task.name);
  const [schedule, setSchedule] = useState(task.schedule);
  const [command, setCommand] = useState(task.command);
  const [timeoutStr, setTimeoutStr] = useState(task.timeoutSec != null ? String(task.timeoutSec) : "");
  const toggle = useMutation({ mutationFn: (enabled: boolean) => api.updateAppTask(appId, task.id, { enabled }), onSuccess: invalidate });
  const del = useMutation({ mutationFn: () => api.deleteAppTask(appId, task.id), onSuccess: () => { invalidate(); toast(t("common.deletedNamed", { name: task.name }), "success"); } });
  const run = useMutation({
    mutationFn: () => api.runAppTask(appId, task.id),
    onSuccess: () => {
      toast(t("apps.taskRunStarted"), "success");
      invalidate();
      // the run finishes asynchronously; give it a moment, then refresh the history so the new row appears.
      setTimeout(() => qc.invalidateQueries({ queryKey: ["appTaskRuns", appId, task.id] }), 1500);
    },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("apps.actionFailed"), "error"),
  });
  const edit = useMutation({
    mutationFn: () => api.updateAppTask(appId, task.id, { name, schedule, command, timeoutSec: timeoutStr.trim() ? Number(timeoutStr) : null }),
    onSuccess: () => { setEditing(false); invalidate(); },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("apps.actionFailed"), "error"),
  });
  const startEdit = () => { setName(task.name); setSchedule(task.schedule); setCommand(task.command); setTimeoutStr(task.timeoutSec != null ? String(task.timeoutSec) : ""); setEditing(true); };

  if (editing) {
    return (
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <input style={{ ...envField, width: 140 }} placeholder={t("apps.taskName")} value={name} onChange={(e) => setName(e.target.value)} aria-label={t("apps.taskName")} />
        <input style={{ ...envField, width: 130 }} placeholder={t("apps.taskSchedule")} value={schedule} onChange={(e) => setSchedule(e.target.value)} aria-label={t("apps.taskSchedule")} />
        <input style={{ ...envField, flex: 1, minWidth: 160 }} placeholder={t("apps.taskCommand")} value={command} onChange={(e) => setCommand(e.target.value)} aria-label={t("apps.taskCommand")} />
        <input style={{ ...envField, width: 110 }} type="number" min={1} max={3600} placeholder={t("apps.taskTimeout")} title={t("apps.taskTimeoutHint")} value={timeoutStr} onChange={(e) => setTimeoutStr(e.target.value)} aria-label={t("apps.taskTimeout")} />
        <Btn onClick={() => edit.mutate()} disabled={edit.isPending || !name.trim() || !schedule.trim() || !command.trim()}>{t("common.save")}</Btn>
        <Btn variant="ghost" onClick={() => setEditing(false)}>{t("common.cancel")}</Btn>
      </div>
    );
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <CheckInput aria-label={t("apps.taskEnabled")} checked={task.enabled} disabled={toggle.isPending} onChange={(e) => toggle.mutate(e.target.checked)} />
        <span style={{ fontSize: 13, width: 120, overflow: "hidden", textOverflow: "ellipsis" }}>{task.name}</span>
        {!task.enabled && <Badge>{t("common.disabled")}</Badge>}
        <span className="mono" style={{ fontSize: 12, color: "var(--c-tx3)", width: 110 }}>{task.schedule}</span>
        <span className="mono" style={{ fontSize: 12, color: "var(--c-tx2)", flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{task.command}</span>
        {task.timeoutSec != null && <span style={{ fontSize: 12, color: "var(--c-tx3)" }} title={t("apps.taskTimeoutHint")}>{t("apps.taskTimeoutShort", { n: task.timeoutSec })}</span>}
        {task.timezone && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.taskZone", { timezone: task.timezone })}</span>}
        {task.container && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.taskService", { service: task.container })}</span>}
        {task.lastRunAt && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.taskLastRun")}: {formatDateTime(task.lastRunAt)}</span>}
        <IconBtn label={t("apps.taskRunNow")} onClick={() => run.mutate()} disabled={run.isPending}><Play size={14} /></IconBtn>
        <IconBtn label={t("apps.taskHistory")} onClick={() => setShowHistory((v) => !v)}><History size={14} /></IconBtn>
        <IconBtn label={t("common.edit")} onClick={startEdit}><Pencil size={14} /></IconBtn>
        <IconBtn label={t("common.delete")} danger loading={del.isPending} onClick={async () => { if (await confirm({ body: t("common.deleteConfirm"), danger: true })) del.mutate(); }}><X size={14} /></IconBtn>
      </div>
      {showHistory && <TaskRunHistory appId={appId} taskId={task.id} />}
    </div>
  );
}

export function ScheduledTasksCard({ id }: { id: string }) {
  const t = useT();
  const qc = useQueryClient();
  const { data: tasks = [] } = useQuery({ queryKey: ["appTasks", id], queryFn: () => api.listAppTasks(id) });
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("");
  const [command, setCommand] = useState("");
  const [timeoutStr, setTimeoutStr] = useState("");
  const add = useMutation({
    mutationFn: () => api.createAppTask(id, { name, schedule, command, timeoutSec: timeoutStr.trim() ? Number(timeoutStr) : null }),
    onSuccess: () => { setName(""); setSchedule(""); setCommand(""); setTimeoutStr(""); qc.invalidateQueries({ queryKey: ["appTasks", id] }); },
  });

  return (
    <SectionCard title={t("apps.tasks")} desc={t("apps.tasksDesc")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12 }}>
        {tasks.map((tk) => <TaskRow key={tk.id} appId={id} task={tk} />)}
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <input style={{ ...envField, width: 140 }} placeholder={t("apps.taskName")} value={name} onChange={(e) => setName(e.target.value)} aria-label={t("apps.taskName")} />
        <input style={{ ...envField, width: 130 }} placeholder={t("apps.taskSchedule")} value={schedule} onChange={(e) => setSchedule(e.target.value)} aria-label={t("apps.taskSchedule")} />
        <input style={{ ...envField, flex: 1, minWidth: 160 }} placeholder={t("apps.taskCommand")} value={command} onChange={(e) => setCommand(e.target.value)} aria-label={t("apps.taskCommand")} />
        <input style={{ ...envField, width: 110 }} type="number" min={1} max={3600} placeholder={t("apps.taskTimeout")} title={t("apps.taskTimeoutHint")} value={timeoutStr} onChange={(e) => setTimeoutStr(e.target.value)} aria-label={t("apps.taskTimeout")} />
        <Btn onClick={() => add.mutate()} disabled={add.isPending || !name || !schedule || !command}>{t("apps.addTask")}</Btn>
      </div>
      {add.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(add.error as Error).message}</div>}
    </SectionCard>
  );
}

export function PreviewCard({ id, previewEnabled, domain, excludeKeys, limit, ttlHours, labels }: { id: string; previewEnabled: boolean; domain: string | null; excludeKeys: string[]; limit: number | null; ttlHours: number | null; labels: string[] }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [exclude, setExclude] = useState(excludeKeys.join("\n"));
  const [lim, setLim] = useState(limit != null ? String(limit) : "");
  const [ttl, setTtl] = useState(ttlHours != null ? String(ttlHours) : "");
  const [lab, setLab] = useState(labels.join("\n"));
  const savedKeys = excludeKeys.join("\n");
  const savedLabels = labels.join("\n");
  useEffect(() => {
    setExclude(savedKeys);
    setLim(limit != null ? String(limit) : "");
    setTtl(ttlHours != null ? String(ttlHours) : "");
    setLab(savedLabels);
  }, [savedKeys, limit, ttlHours, savedLabels]);
  const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
  const num = (s: string) => (s.trim() ? Number(s) : null);
  const excludeDirty = lines(exclude).join("\n") !== savedKeys || num(lim) !== limit || num(ttl) !== ttlHours || lines(lab).join("\n") !== savedLabels;
  const { data: previews = [] } = useQuery({
    queryKey: ["appPreviews", id],
    queryFn: () => api.getAppPreviews(id),
    enabled: previewEnabled,
  });
  const invalidate = () =>
    Promise.all([qc.invalidateQueries({ queryKey: ["appPreviews", id] }), qc.invalidateQueries({ queryKey: ["app", id] })]);
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.setPreviewEnabled(id, enabled),
    onSuccess: invalidate,
  });
  const saveExclude = useMutation({
    mutationFn: () => api.setPreviewEnabled(id, previewEnabled, { excludeEnvKeys: lines(exclude), limit: num(lim), ttlHours: num(ttl), labels: lines(lab) }),
    onSuccess: invalidate,
    meta: { successMessage: t("apps.saved") },
  });
  useUnsavedChanges(excludeDirty && !saveExclude.isPending);
  const del = useMutation({
    mutationFn: (previewId: string) => api.deletePreview(id, previewId),
    onSuccess: invalidate,
    meta: { successMessage: t("common.deleted") },
  });

  const hint = { fontSize: 12, color: "var(--c-tx3)", margin: "4px 0 0" } as const;

  return (
    <SectionCard title={t("apps.preview")} desc={t("apps.previewDesc")}>
      {!domain ? (
        <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.previewNeedsDomain")}</div>
      ) : (
        <>
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, marginBottom: 8 }}>
            <CheckInput
              checked={previewEnabled}
              disabled={toggle.isPending}
              onChange={(e) => toggle.mutate(e.target.checked)}
            />
            {t("apps.previewEnable")}
          </label>
          <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 4px" }}>
            {t("apps.previewWildcardHint", { domain })}
          </p>
          <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 12px" }}>{t("apps.previewForkNote")}</p>
          {previewEnabled && (
            <div style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 4 }}>{t("apps.previewExcludeEnv")}</div>
              <textarea
                className="mono"
                value={exclude}
                spellCheck={false}
                onChange={(e) => setExclude(e.target.value)}
                placeholder={"DATABASE_URL\nSTRIPE_SECRET_KEY"}
                aria-label={t("apps.previewExcludeEnv")}
                style={{ width: "100%", minHeight: 64, maxHeight: 160, resize: "vertical", fontSize: 12, lineHeight: 1.5, color: "var(--c-tx)", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10, boxSizing: "border-box" }}
              />
              <p style={hint}>{t("apps.previewExcludeEnvHint")}</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 16, marginTop: 10 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--c-tx3)" }}>
                  {t("apps.previewLimit")}
                  <input style={{ ...envField, width: 100 }} type="number" min={1} max={100} value={lim} onChange={(e) => setLim(e.target.value)} placeholder="∞" aria-label={t("apps.previewLimit")} />
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--c-tx3)" }}>
                  {t("apps.previewTtl")}
                  <input style={{ ...envField, width: 100 }} type="number" min={1} max={8760} value={ttl} onChange={(e) => setTtl(e.target.value)} placeholder="∞" aria-label={t("apps.previewTtl")} />
                </label>
              </div>
              <p style={hint}>{t("apps.previewLimitHint")} {t("apps.previewTtlHint")}</p>
              <div style={{ fontSize: 12, color: "var(--c-tx3)", margin: "10px 0 4px" }}>{t("apps.previewLabels")}</div>
              <textarea
                value={lab}
                spellCheck={false}
                onChange={(e) => setLab(e.target.value)}
                placeholder="preview"
                aria-label={t("apps.previewLabels")}
                style={{ width: "100%", minHeight: 44, maxHeight: 120, resize: "vertical", fontSize: 12, lineHeight: 1.5, color: "var(--c-tx)", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10, boxSizing: "border-box" }}
              />
              <p style={hint}>{t("apps.previewLabelsHint")}</p>
              {saveExclude.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(saveExclude.error as Error).message}</div>}
              <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 8 }}>
                <Btn variant="ghost" onClick={() => saveExclude.mutate()} disabled={saveExclude.isPending || !excludeDirty}>{t("apps.save")}</Btn>
              </div>
            </div>
          )}
          {previewEnabled && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {previews.length === 0 && (
                <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.previewNone")}</div>
              )}
              {previews.map((p) => (
                <div key={p.id} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "6px 10px" }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>{t(previewRefLabelKey(p.prProvider), { n: p.prNumber ?? "?" })}</span>
                  <span className="mono" style={{ fontSize: 12, color: "var(--c-tx3)" }}>{p.gitBranch}</span>
                  {p.prHeadSha && <span className="mono" style={{ fontSize: 12, color: "var(--c-tx3)" }}>{p.prHeadSha.slice(0, 7)}</span>}
                  <span style={{ flex: 1 }} />
                  {p.url && (
                    <a href={p.url} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: "var(--c-lapis)" }}>
                      {p.url} {t("apps.open")}
                    </a>
                  )}
                  <IconBtn label={t("common.delete")} danger loading={del.isPending && del.variables === p.id} onClick={async () => { if (await confirm({ body: t("common.deleteConfirm"), danger: true })) del.mutate(p.id); }}><X size={14} /></IconBtn>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {toggle.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(toggle.error as Error).message}</div>}
    </SectionCard>
  );
}

/** Header badge of a preview app: "Preview · MR !n" for GitLab, "Preview · PR #n" otherwise. */
export function PreviewBadge({ provider, n }: { provider: PrProvider | null; n: number | null }) {
  const t = useT();
  return <Badge tone="lapis">{t(previewBadgeKey(provider), { n: n ?? "?" })}</Badge>;
}

/** Which events to enable per git host, plus where to look when no preview appears. Shown under the webhook
 *  URL + secret, which are the same for every provider. */
export function WebhookEventHelp() {
  const t = useT();
  const line = { fontSize: 12, color: "var(--c-tx3)", margin: "0 0 4px" } as const;
  return (
    <div style={{ marginTop: 12 }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", marginBottom: 4 }}>{t("apps.webhookHelpTitle")}</div>
      <p style={line}>{t("apps.webhookHelpGithub")}</p>
      <p style={line}>{t("apps.webhookHelpGitlab")}</p>
      <p style={line}>{t("apps.webhookHelpGitea")}</p>
      <p style={line}>{t("apps.webhookHelpBitbucket")}</p>
      <p style={{ ...line, marginTop: 6 }}>{t("apps.webhookDeliveryHint")}</p>
    </div>
  );
}

export function AppDescriptionCard({ id, description }: { id: string; description: string | null }) {
  const t = useT();
  const qc = useQueryClient();
  const [desc, setDesc] = useState(description ?? "");
  useEffect(() => { setDesc(description ?? ""); }, [description]);
  const dirty = desc.trim() !== (description ?? "");
  const save = useMutation({
    mutationFn: () => api.setAppDescription(id, desc.trim() || null),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });
  useUnsavedChanges(dirty && !save.isPending);
  return (
    <SectionCard title={t("apps.description")} desc={t("apps.descriptionHint")}>
      <textarea
        value={desc}
        onChange={(e) => setDesc(e.target.value)}
        placeholder={t("apps.descriptionPlaceholder")}
        aria-label={t("apps.description")}
        maxLength={2000}
        spellCheck={false}
        style={{ width: "100%", minHeight: 56, maxHeight: 160, resize: "vertical", fontSize: 13, lineHeight: 1.5, color: "var(--c-tx)", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10, boxSizing: "border-box" }}
      />
      <div style={{ marginTop: 8 }}>
        <Btn onClick={() => save.mutate()} disabled={!dirty || save.isPending}>{t("apps.save")}</Btn>
      </div>
    </SectionCard>
  );
}
