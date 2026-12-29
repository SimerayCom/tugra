"use client";

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { TruncatedValue } from "../../../../components/truncated-value";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../../../../lib/api";
import { appStatusDisplay, appSourceSummary, deleteCleanupOptions, deployErrorKey, isDockerfileApp, quickRollbackTarget, webhookUrl } from "../../../../lib/apps";
import { statusLabel } from "../../../../lib/status";
import { linkServices } from "../../../../lib/log-container";
import { useDeployLogStream } from "../../../../hooks/useDeployLogStream";
import { type ChartEvent } from "../../../../components/charts";
import { ConfigMountsCard } from "../../../../components/config-mounts-card";
import { DatabaseLinksCard } from "../../../../components/database-links-card";
import { EnvCard } from "../../../../components/env-card";
import { AppSecretRefsCard } from "../../../../components/app-secret-refs-card";
import { TerminalModal } from "../../../../components/terminal-modal";
import { CloneAppModal } from "../../../../components/clone-app-modal";
import { AppMoveBanner } from "../../../../components/app-move-banner";
import { MoveAppCard } from "../../../../components/move-app-card";
import { RenameModal } from "../../../../components/rename-modal";
import { ExposeModal } from "../../../../components/expose-modal";
import { resourceBreadcrumb } from "../../../../lib/breadcrumb";
import { useTabState } from "../../../../hooks/useTabState";
import { useIsMobile } from "../../../../hooks/useIsMobile";
import { DeployFailureBox } from "../../../../components/deploy-failure-box";
import { AppQuickActions } from "../../../../components/app-quick-actions";
import { useLeaveGuard } from "../../../../hooks/useUnsavedChanges";
import { CopyRow } from "../../../../components/copy-row";
import { Menu } from "../../../../components/menu";
import { useConfirm } from "../../../../components/confirm";
import type { TerminalTarget } from "../../../../lib/ws";
import { EnvironmentCard } from "../../../../components/environment-card";
import { ClusterDeployCard } from "../../../../components/cluster-deploy-card";
import { TagsCard } from "../../../../components/tags";
import { useT } from "../../../../i18n/provider";
import { useToast } from "../../../../components/toast";
import { Btn, Card, SectionCard, Spinner } from "../../../../components/ui";
import { PageHeader } from "../../../../components/page-header";
import { useProjectColor } from "../../../../components/project-dot";
import { ScopedTeamBadge, useTeamContext } from "../../../../components/team-scope";
import { AppLogo } from "../../../../components/app-logo";
import { appLogoProps } from "../../../../lib/app-icon";
import { ErrorState } from "../../../../components/error-state";
import { ExtraPortsCard } from "../../../../components/extra-ports-card";
import { ReadOnlyRootfsCard } from "../../../../components/read-only-rootfs-card";
import { ProxyCidrEnvCard } from "../../../../components/proxy-cidr-env-card";
import { LimitsCard } from "../../../../components/limits-card";
import { HealthCheckCard } from "../../../../components/health-check-card";
import { DockerOptionsCard } from "../../../../components/docker-options-card";
import { ProxyLabelsToggle } from "../../../../components/proxy-labels-toggle";
import { ContainerLabelsCard } from "../../../../components/container-labels-card";
import { DomainCard } from "../../../../components/domain-card";
import { Tabs } from "../../../../components/tabs-nav";
import { ConfigLayout } from "../../../../components/config-layout";
import { CONFIG_GROUP_KEYS, backupVolumes, visibleConfigGroups, type ConfigCardId } from "../../../../lib/config-groups";
import { resolveTab } from "../../../../lib/tab-param";
import { LayoutDashboard, Settings2, Rocket, Activity, BarChart3, ScrollText, FolderOpen, Hammer, RotateCw, Play, Square, Terminal, CloudDownload, CloudUpload, Pencil, Trash2, Copy, Waypoints } from "lucide-react";
import { CONFIG_GROUP_ICONS, actionGroup } from "./app-detail-shared";
import { AnalyticsTab } from "./app-detail-analytics-tab";
import { ObserveTab } from "../../../../components/observe/observe-tab";
import { AppLinksMenu } from "./app-links-menu";
import { SourceCard, BuildSettingsCard, BuildArgsCard, BuildSecretsCard, DeploySettingsCard, BuildConfigCard, ContainerCommandCard, RestartPolicyCard, ContainerPortCard, DeployHooksCard, CredentialsCard, WatchPathsCard } from "./app-detail-build-cards";
import { ExtraDomainsCard, ServiceDomainsCard, DomainOptionsCard, CustomCertCard, RedirectsCard, BasicAuthCard, NetworkAliasesCard, NetworkingCard } from "./app-detail-domain-cards";
import { VolumesCard, HostMountsCard, VolumeBackupsCard } from "./app-detail-storage-cards";
import { ImageUpdateBadge, ImageUpdateCard } from "./image-update-card";
import { AppImageScanCard } from "../../../../components/image-scan-card";
import { PendingChangesBadge } from "../../../../components/pending-changes-badge";
import { GitReport } from "../../../../components/git-report";
import { DeployGateBox } from "../../../../components/deploy-gate-box";
import { DeployGateCard } from "../../../../components/deploy-gate-card";
import { DeployChecks } from "../../../../components/deploy-checks";
import { ScheduledTasksCard, PreviewCard, AppDescriptionCard, ComposeEditorCard, ComposeOpenPortsNotice, HealthSilentNotice, AdoptedStackCard, GitComposeSourceCard, AppIconCard, AppOverview, ComposePreviewPanel, ContainerPickerModal, PreviewBadge, WebhookEventHelp } from "./app-detail-misc-cards";
import { ArchivedDeployments, DeploymentsTab, MetricsTab, LogsTab, FilesTab } from "./app-detail-tabs";
import { CheckInput } from "@/components/native-controls";

export default function AppDetailPage() {
  const t = useT();
  const id = String(useParams().id);
  const qc = useQueryClient();
  const router = useRouter();
  const sp = useSearchParams();
  const pathname = usePathname();
  const confirm = useConfirm();
  const toast = useToast();

  const { data: appData, isLoading, isError, refetch } = useQuery({
    queryKey: ["app", id],
    queryFn: () => api.getApp(id),
    refetchInterval: 5000,
  });
  const projectColor = useProjectColor(appData?.projectId);
  const { crumb: teamCrumbFor } = useTeamContext();
  // Slim list (no per-row logs: up to 20 × 64 KiB per poll otherwise); a row's full log lives on its own page.
  const { data: deployments = [] } = useQuery({
    queryKey: ["deployments", id],
    queryFn: () => api.getDeployments(id, { slim: true }),
    refetchInterval: 5000,
  });
  // Deploy markers for the Metrics charts — "did this deploy cause the spike?". Only events that actually
  // changed the running container get a marker: a SUCCESS deploy, or a rollback. A failed/cancelled/queued
  // deploy never swapped the container, so it must not imply a code change at that moment. The timestamp is
  // the cutover (the start of the run + its duration; a queued deploy starts later than it was asked for). Only in-range markers render.
  const deployEvents = useMemo<ChartEvent[]>(
    () =>
      deployments
        .filter((d) => d.status === "SUCCESS" || d.kind === "ROLLBACK" || d.kind === "AUTO_ROLLBACK")
        .map((d) => ({
          ts: new Date(d.startedAt ?? d.createdAt).getTime() + (d.durationMs ?? 0),
          kind: d.kind === "AUTO_ROLLBACK" ? "error" : d.kind === "ROLLBACK" ? "restart" : "deploy",
          label: d.commitMessage ?? (d.commitSha ? d.commitSha.slice(0, 7) : undefined),
        })),
    [deployments],
  );

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["app", id] });
    qc.invalidateQueries({ queryKey: ["deployments", id] });
  };
  const errMsg = (e: unknown) => (e instanceof Error && e.message ? e.message : t("apps.actionFailed"));
  // Optimistic deploy: true from the click until the deploy has been seen running and then finished
  // (or it failed to start / a safety timeout elapses), so the log stream attaches immediately.
  const [optimisticDeploy, setOptimisticDeploy] = useState(false);
  const deploy = useMutation({
    mutationFn: (opts?: { noCache?: boolean }) => api.deployApp(id, opts),
    onSuccess: invalidate,
    onError: (e) => {
      setOptimisticDeploy(false);
      const key = e instanceof ApiError ? deployErrorKey(e.code) : null;
      toast(key ? t(key) : errMsg(e), "error");
    },
  });
  // The lifecycle calls return only once the agent has done the work, and a restart leaves the status at
  // RUNNING, so without a toast the click looks like it did nothing. Name the app: the toast outlives the page.
  const lifecycleDone = (key: "apps.stopped" | "apps.started" | "apps.restarted") => () => {
    invalidate();
    toast(t(key, { name: appData?.name ?? "" }), "success");
  };
  const stop = useMutation({ mutationFn: () => api.stopApp(id), onSuccess: lifecycleDone("apps.stopped"), onError: (e) => toast(errMsg(e), "error") });
  const start = useMutation({ mutationFn: () => api.startApp(id), onSuccess: lifecycleDone("apps.started"), onError: (e) => toast(errMsg(e), "error") });
  const restart = useMutation({ mutationFn: () => api.restartApp(id), onSuccess: lifecycleDone("apps.restarted"), onError: (e) => toast(errMsg(e), "error") });
  // One-tap rollback (mobile quick actions): back to the previous good version, then watch it on its deployment page.
  const quickRollback = useMutation({
    mutationFn: (deploymentId: string) => api.rollbackApp(id, deploymentId),
    onSuccess: (r) => {
      invalidate();
      toast(t("apps.quickRolledBack", { name: appData?.name ?? "" }), "success");
      if (r?.id) router.push(`/apps/${id}/deployments/${r.id}`);
    },
    onError: (e) => toast(errMsg(e), "error"),
  });
  const isMobile = useIsMobile();
  // Read at mutate() time (a stable ref, not a captured state value) so the keep-volumes choice the user
  // ticked in the confirm dialog isn't lost to a stale closure inside the async handler.
  const keepVolumes = useRef(false);
  const removeImages = useRef(false);
  const pruneNetworks = useRef(false);
  const pruneBuildCache = useRef(false);
  const del = useMutation({
    mutationFn: () => api.deleteApp(id, { keepVolumes: keepVolumes.current, removeImages: removeImages.current, pruneNetworks: pruneNetworks.current, pruneBuildCache: pruneBuildCache.current }),
    onSuccess: () => router.replace("/apps"),
    onError: (e) => toast(errMsg(e), "error"),
  });
  // Shared by the header "…" menu and the Danger-zone card, so one delete flow with its typed-name
  // guard and keep-volumes / remove-images opt-ins lives in a single place.
  const confirmAndDelete = async () => {
    if (!appData || del.isPending || appData.move) return; // guard both entry points (header "…" menu + Danger-zone card) against a double-fire; a move in progress locks it
    keepVolumes.current = false;
    removeImages.current = false;
    pruneNetworks.current = false;
    pruneBuildCache.current = false;
    // Offer "also remove images" only for Image/Git apps — a compose app's images are its
    // upstream/compose-built tags, which the hub intentionally never removes.
    // A stack adopted in place is only unregistered: its containers, volumes and files stay, so none of the cleanup
    // opt-ins apply and the dialog must not claim anything is removed.
    if (appData.composeAdopt) {
      if (await confirm({ title: t("apps.delete"), body: t("apps.deleteConfirmAdopted"), danger: true, confirmText: appData.name })) del.mutate();
      return;
    }
    const boxes = [{ label: t("apps.keepVolumes"), ref: keepVolumes }];
    if (appData.source !== "COMPOSE") boxes.push({ label: t("apps.removeImages"), ref: removeImages });
    // Custom networks: classic non-compose apps with a network of their own (the shared tugra-apps bridge is never
    // listed). Build cache: only apps that build, on a single server (swarm cleanup isn't wired).
    const cleanup = deleteCleanupOptions(appData);
    if (cleanup.networks.length > 0) boxes.push({ label: t("apps.pruneNetworks", { names: cleanup.networks.join(", ") }), ref: pruneNetworks });
    if (cleanup.buildCache) boxes.push({ label: t("apps.pruneBuildCache"), ref: pruneBuildCache });
    if (await confirm({ title: t("apps.delete"), body: appData.source === "COMPOSE" ? t("apps.deleteConfirmCompose") : t("apps.deleteConfirm"), danger: true, confirmText: appData.name, checkbox: boxes })) del.mutate();
  };
  const regen = useMutation({
    mutationFn: () => api.regenerateWebhook(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });
  const autoDeployMut = useMutation({
    mutationFn: (enabled: boolean) => api.setAppAutoDeploy(id, enabled),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });
  const skipUnchangedMut = useMutation({
    mutationFn: (enabled: boolean) => api.setAppSkipUnchangedPush(id, enabled),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });
  const cancelDeploy = useMutation({
    mutationFn: (deploymentId: string) => api.cancelDeployment(id, deploymentId),
    onSuccess: invalidate,
    meta: { successMessage: t("apps.deployCancelled") },
  });
  const tags = useMutation({
    mutationFn: (next: string[]) => api.setAppTags(id, next),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });

  // Deployments come newest-first; a leading RUNNING one means a live deploy.
  const deployActive = deployments[0]?.status === "RUNNING";
  const seenActive = useRef(false);
  useEffect(() => {
    if (!optimisticDeploy) { seenActive.current = false; return; }
    if (deployActive) { seenActive.current = true; return; }
    if (seenActive.current && !deploy.isPending) { setOptimisticDeploy(false); return; }
    const timer = setTimeout(() => setOptimisticDeploy(false), 20000); // never hold the stream open forever
    return () => clearTimeout(timer);
  }, [optimisticDeploy, deployActive, deploy.isPending]);
  const streamActive = deployActive || deploy.isPending || optimisticDeploy;
  const live = useDeployLogStream(id, streamActive);
  // The stream reports a final SUCCESS/FAILED + exit code the UI used to ignore — toast it once so a deploy's
  // outcome is visible even if the operator looked away. The ref makes it fire once per completion.
  const deployDone = useRef(false);
  useEffect(() => {
    if (!live.done) { deployDone.current = false; return; }
    if (live.status && !deployDone.current) {
      deployDone.current = true;
      if (live.status === "SUCCESS") toast(t("apps.deploySucceeded"), "success");
      else toast(t("apps.deployFailed", { code: live.exitCode ?? "?" }), "error");
    }
  }, [live.done, live.status, live.exitCode, toast, t]);
  const [shell, setShell] = useState<TerminalTarget | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [exposeOpen, setExposeOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [cloneOpen, setCloneOpen] = useState(false);
  const rename = useMutation({
    mutationFn: (name: string) => api.renameApp(id, name),
    onSuccess: () => { setRenameOpen(false); qc.invalidateQueries({ queryKey: ["app", id] }); },
  });
  // Overview is merged with Configuration (Coolify-style): the one "overview" tab renders a left sub-nav
  // whose first section is the summary and the rest are the config groups. An old ?tab=configuration link
  // simply falls back to "overview" (resolveTab drops the now-unknown key).
  const tabDefs = [
    { key: "overview", label: t("apps.tabOverview"), icon: LayoutDashboard },
    { key: "deployments", label: t("apps.tabDeployments"), badge: deployments.length, icon: Rocket },
    { key: "metrics", label: t("apps.tabMetrics"), icon: Activity },
    // Visitor analytics are read-level (like /traffic), so every viewer sees the tab.
    { key: "analytics", label: t("apps.tabAnalytics"), icon: BarChart3 },
    { key: "logs", label: t("apps.tabLogs"), icon: ScrollText },
    // Same permission as the logs: what the app reports says as much about it.
    ...(appData?.canWrite ? [{ key: "observe", label: t("apps.tabObserve"), icon: Waypoints }] : []),
    // Files listing is writer-only (the hub endpoint requires write permission), like logs/config.
    ...(appData?.canWrite ? [{ key: "files", label: t("apps.tabFiles"), icon: FolderOpen }] : []),
  ];
  const [tab, setTab] = useTabState("overview", tabDefs.map((d) => d.key));
  // The Deploy -> Logs jump unmounts the config cards (tabs render conditionally), so it leaves them like a tab click does.
  const guardLeave = useLeaveGuard();
  // Overview/Configuration sub-nav section, deep-linked as ?section=. "overview" is the first section
  // (the summary); the rest are the config groups. Default lands on the summary.
  const [sectionRaw, setSection] = useTabState("overview", ["overview", ...CONFIG_GROUP_KEYS], "section");
  // Jump into a specific sub-nav section from elsewhere (e.g. the not-deployed banner). Writes tab + section
  // in ONE navigation so the two useTabState setters don't race (each rebuilds the URL from the same snapshot).
  const goToSection = (section: string) => {
    const params = new URLSearchParams(sp.toString());
    params.delete("tab"); // "overview" is the tab fallback → omit the param
    if (section === "overview") params.delete("section");
    else params.set("section", section);
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  // The Logs tab shows the last deploy's log when nothing is streaming; the slim list has no logs, so load that
  // one row lazily (only while the Logs tab is open and no deploy is live).
  const lastDepId = deployments[0]?.id;
  const { data: lastDep } = useQuery({
    queryKey: ["deployment", id, lastDepId ?? ""],
    queryFn: () => api.getDeployment(id, lastDepId!),
    enabled: tab === "logs" && !!lastDepId && !streamActive,
  });

  if (isError && !appData) return <div style={{ padding: "var(--page-pad)" }}><ErrorState onRetry={() => refetch()} /></div>;
  if (isLoading || !appData) return <div style={{ padding: "var(--page-pad)" }}><Spinner /></div>;

  // Guard BEFORE mutating: with a dirty card, "Stay" must cancel the deploy as well as the jump to Logs.
  const onDeploy = (opts?: { noCache?: boolean }) => { if (appData.move) return; guardLeave(() => { setOptimisticDeploy(true); deploy.mutate(opts); setTab("logs"); }); };
  // A live app move pauses deploys, lifecycle actions, rollbacks and every config edit (the hub answers 409 anyway).
  const moveLocked = !!appData.move;
  const lockTitle = moveLocked ? t("apps.moveLockedTooltip") : undefined;
  const lockedContent = (node: ReactNode): ReactNode =>
    moveLocked ? (
      <fieldset disabled title={lockTitle} aria-label={t("apps.moveLockedTooltip")} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        {node}
      </fieldset>
    ) : node;
  const deployingNow = deploy.isPending || optimisticDeploy;
  const isRunning = appData.status === "RUNNING";
  const logServices = linkServices(appData.links); // compose services that serve a link: the log tab starts on one of them
  const statusDisplay = appStatusDisplay(appData);
  const headerStatus = deployingNow && appData.status !== "RUNNING" ? { label: statusLabel(t, "DEPLOYING"), color: "var(--c-run)" } : { label: statusLabel(t, statusDisplay.key), color: statusDisplay.color };
  const primary: "deploy" | "restart" | "start" = appData.status === "RUNNING" ? "restart" : appData.status === "STOPPED" ? "start" : "deploy";

  // Configuration tab is a Coolify-style left sub-nav: group gating lives in config-groups.ts,
  // and each card's JSX is a thunk so a null webhookToken/domain never renders (and never throws).
  const configGroups = visibleConfigGroups(appData);
  const activeSection = resolveTab(sectionRaw, ["overview", ...configGroups.map((g) => g.key)], "overview");
  const renderConfigCard: Record<ConfigCardId, () => ReactNode> = {
    description: () => <AppDescriptionCard id={id} description={appData.description} />,
    deploySettings: () => (
      <DeploySettingsCard id={id} deployStrategy={appData.deployStrategy} rollbackOnFailure={appData.rollbackOnFailure} imagesToKeep={appData.imagesToKeep} postCutoverSoakSec={appData.postCutoverSoakSec} stopGracePeriodSec={appData.stopGracePeriodSec} drainSec={appData.drainSec} clustered={!!appData.clusterId} zeroDowntime={appData.zeroDowntime} healthInterval={appData.healthInterval} />
    ),
    clusterDeploy: () => (
      <ClusterDeployCard id={id} teamId={appData.teamId} clusterId={appData.clusterId} replicas={appData.replicas} placement={appData.placement} volumes={appData.volumes} constraintServerId={appData.constraintServerId} />
    ),
    environment: () => <EnvironmentCard kind="app" id={id} environmentId={appData.environmentId} />,
    move: () => <MoveAppCard app={appData} />,
    tags: () => <TagsCard tags={appData.tags} canWrite={appData.canWrite} onSave={(next) => tags.mutate(next)} saving={tags.isPending} />,
    source: () => <SourceCard id={id} source={appData.source} gitUrl={appData.gitUrl} gitBranch={appData.gitBranch} gitCommit={appData.gitCommit} image={appData.image} composePath={appData.composePath} composeFileUsed={appData.composeFileUsed} gitSubmodules={appData.gitSubmodules} gitSourceId={appData.gitSourceId} teamId={appData.teamId} hasGitToken={appData.hasGitToken} isPreview={appData.isPreview} />,
    build: () => <BuildSettingsCard id={id} buildType={appData.buildType} dockerfilePath={appData.dockerfilePath} dockerBuildTarget={appData.dockerBuildTarget} inlineDockerfile={appData.inlineDockerfile} baseDirectory={appData.baseDirectory} buildCommand={appData.buildCommand} outputDir={appData.outputDir} nixpacksInstallCmd={appData.nixpacksInstallCmd} nixpacksBuildCmd={appData.nixpacksBuildCmd} nixpacksStartCmd={appData.nixpacksStartCmd} gitSubmodules={appData.gitSubmodules} gitLfs={appData.gitLfs} gitShallowClone={appData.gitShallowClone} disableBuildCache={appData.disableBuildCache} injectEnvAsBuildArgs={appData.injectEnvAsBuildArgs} sourceCommitMode={appData.sourceCommitMode} noRepo={isDockerfileApp(appData)} />,
    buildConfig: () => (
      <BuildConfigCard id={id} teamId={appData.teamId} registryId={appData.registryId} pushToRegistry={appData.pushToRegistry} buildServerId={appData.buildServerId} source={isDockerfileApp(appData) ? "IMAGE" : appData.source} gitBranch={appData.gitBranch} pushImageName={appData.pushImageName} pushImageTag={appData.pushImageTag} />
    ),
    buildArgs: () => <BuildArgsCard id={id} source={appData.source} buildType={appData.buildType} />,
    buildSecrets: () => <BuildSecretsCard id={id} buildType={appData.buildType} source={appData.source} />,
    dockerOptions: () => <DockerOptionsCard id={id} dockerOptions={appData.dockerOptions} allowPrivileged={appData.allowPrivilegedDockerOptions} allowProxyLabels={appData.allowProxyLabels} />,
    containerLabels: () => <ContainerLabelsCard id={id} source={appData.source} clusterId={appData.clusterId} isPreview={appData.isPreview} customLabels={appData.customLabels} />,
    containerCommand: () => <ContainerCommandCard id={id} entrypoint={appData.containerEntrypoint} command={appData.containerCommand} />,
    restartPolicy: () => <RestartPolicyCard id={id} restartPolicy={appData.restartPolicy} restartMaxRetries={appData.restartMaxRetries} />,
    deployHooks: () => <DeployHooksCard id={id} pre={appData.preDeployCommand} post={appData.postDeployCommand} source={appData.source} composeHookService={appData.composeHookService} composeServices={appData.composeServices} />,
    credentials: () => (
      <CredentialsCard id={id} teamId={appData.teamId} source={appData.source} gitUrl={appData.gitUrl} composePath={appData.composePath} hasGitToken={appData.hasGitToken} hasGitSshKey={appData.hasGitSshKey} gitSshPublicKey={appData.gitSshPublicKey} registryUrl={appData.registryUrl} registryUser={appData.registryUser} />
    ),
    env: () => <EnvCard id={id} clusterId={appData.clusterId} canWrite={appData.canWrite} flagsEnabled />,
    databaseLinks: () => <DatabaseLinksCard id={id} serverId={appData.serverId} canWrite={appData.canWrite} />,
    secretRefs: () => <AppSecretRefsCard id={id} teamId={appData.teamId} canWrite={appData.canWrite} />,
    expose: () => (
      <Card style={{ padding: 16, marginBottom: 16, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 200 }}>
          <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.exposeTitle")}</div>
          <div style={{ fontSize: 13, color: "var(--c-tx)", marginTop: 2 }}>
            {t(`apps.exposeMode_${appData.exposeMode === "magic" || appData.exposeMode === "port" || appData.exposeMode === "custom" || appData.exposeMode === "none" ? appData.exposeMode : "none"}`)}
            {appData.url ? ` · ${appData.url}` : ""}
          </div>
        </div>
        <Btn variant="ghost" onClick={() => setExposeOpen(true)}>{t("apps.exposeChange")}</Btn>
      </Card>
    ),
    domain: () => <DomainCard id={id} domain={appData.domain} https={appData.https} />,
    extraDomains: () => <ExtraDomainsCard id={id} extraDomains={appData.extraDomains} exposed={!!appData.domain} />,
    serviceDomains: () => <ServiceDomainsCard id={id} />,
    domainOptions: () => {
      const proxyCidr = <ProxyCidrEnvCard id={id} enabled={appData.proxyCidrEnv ?? false} disabledReason={appData.proxyCidrEnv ? null : appData.source === "COMPOSE" ? t("apps.proxyCidrNotCompose") : appData.clusterId ? t("apps.proxyCidrNotSwarm") : null} />;
      // With no domain only TUGRA_PROXY_CIDR is left here, and only while it is on (so it can be turned off).
      if (!appData.domain) return appData.proxyCidrEnv ? proxyCidr : null;
      return (
        <>
          <DomainOptionsCard id={id} domain={appData.domain} https={appData.https} domainRedirect={appData.domainRedirect} securityHeaders={appData.securityHeaders} gzip={appData.gzip} forwardAuth={appData.forwardAuth} ipAllowlist={appData.ipAllowlist} pathPrefix={appData.pathPrefix} stripPrefix={appData.stripPrefix} rateLimit={appData.rateLimit} serverId={appData.serverId} dnsChallenge={appData.dnsChallenge} originLockOutdated={appData.originLockOutdated} cloudflareAop={appData.cloudflareAop} cloudflareAopCa={appData.cloudflareAopCa} originPull={appData.originPull} />
          {proxyCidr}
        </>
      );
    },
    customCert: () =>
      appData.domain ? (
        <CustomCertCard id={id} hasCustomCert={appData.hasCustomCert} certDomains={appData.certDomains} certNotAfter={appData.certNotAfter} />
      ) : null,
    volumes: () => <VolumesCard id={id} volumes={appData.volumes} />,
    hostMounts: () => <HostMountsCard id={id} hostMounts={appData.hostMounts} />,
    volumeBackups: () => (
      <VolumeBackupsCard
        id={id}
        volumes={backupVolumes(appData)}
        teamId={appData.teamId}
        clustered={!!appData.clusterId}
        composeServices={appData.source === "COMPOSE" ? [...new Set(appData.composeVolumes.flatMap((v) => v.mounts.map((m) => m.service)))] : undefined}
      />
    ),
    configMounts: () => <ConfigMountsCard id={id} onDeploy={() => onDeploy()} />,
    healthCheck: () => (
      <HealthCheckCard id={id} healthCheckType={appData.healthCheckType} healthCheckPath={appData.healthCheckPath} healthCheckPort={appData.healthCheckPort} healthCheckMethod={appData.healthCheckMethod} healthCheckScheme={appData.healthCheckScheme} healthCheckResponseText={appData.healthCheckResponseText} healthCmd={appData.healthCmd} timings={{ interval: appData.healthInterval, timeout: appData.healthTimeout, retries: appData.healthRetries, startPeriod: appData.healthStartPeriod, expectedStatus: appData.healthExpectedStatus }} />
    ),
    limits: () => (
      <>
        <LimitsCard id={id} memoryMb={appData.memoryMb} cpus={appData.cpus} reserveMemoryMb={appData.reserveMemoryMb} reserveCpus={appData.reserveCpus} memorySwapMb={appData.memorySwapMb} pidsLimit={appData.pidsLimit} shmSizeMb={appData.shmSizeMb} cpuShares={appData.cpuShares} cpusetCpus={appData.cpusetCpus} gpus={appData.gpus} deployTimeoutSec={appData.deployTimeoutSec} clusterId={appData.clusterId} serverId={appData.serverId} source={appData.source} />
        <ReadOnlyRootfsCard
          id={id}
          readOnlyRootfs={appData.readOnlyRootfs ?? false}
          writablePaths={appData.writablePaths ?? []}
          disabledReason={appData.source === "COMPOSE" ? t("apps.rofsNotCompose") : appData.clusterId ? t("apps.rofsNotSwarm") : null}
        />
      </>
    ),
    scheduledTasks: () => <ScheduledTasksCard id={id} />,
    webhooks: () =>
      appData.webhookToken ? (
        <SectionCard title={t("apps.webhooks")} desc={t("apps.webhookDesc", { branch: appData.gitBranch ?? "main" })}>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <CopyRow label={t("apps.webhookUrl")} value={webhookUrl(appData.webhookToken)} copy={t("apps.copy")} />
            {appData.webhookSecret && (
              <CopyRow label={t("apps.webhookSecret")} value={appData.webhookSecret} copy={t("apps.copy")} secret />
            )}
          </div>
          <WebhookEventHelp />
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--c-tx2)", marginTop: 12 }}>
            <CheckInput checked={appData.autoDeploy} disabled={autoDeployMut.isPending} onChange={(e) => autoDeployMut.mutate(e.target.checked)} />
            {t("apps.autoDeploy")}
          </label>
          <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "2px 0 0 24px" }}>{t("apps.autoDeployHint")}</p>
          <DeployChecks id={id} canWrite={appData.canWrite} canDeploy={appData.canDeploy} onDeploy={() => onDeploy()} />
          <GitReport id={id} canWrite={appData.canWrite} />
          {appData.source === "GIT" && appData.skipUnchangedPushAvailable && (
            <>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--c-tx2)", marginTop: 12 }}>
                <CheckInput checked={appData.skipUnchangedPush ?? false} disabled={skipUnchangedMut.isPending || !appData.canWrite} onChange={(e) => skipUnchangedMut.mutate(e.target.checked)} />
                {t("apps.skipUnchangedPush")}
              </label>
              <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "2px 0 0 24px" }}>{t("apps.skipUnchangedPushHint")}</p>
            </>
          )}
          <div style={{ marginTop: 12 }}>
            <Btn variant="ghost" disabled={regen.isPending} onClick={async () => { if (await confirm({ body: t("apps.regenerateConfirm"), danger: true })) regen.mutate(); }}>
              {t("apps.regenerate")}
            </Btn>
          </div>
        </SectionCard>
      ) : null,
    deployGate: () => <DeployGateCard id={id} />,
    watchPaths: () => <WatchPathsCard id={id} watchPaths={appData.watchPaths} />,
    basicAuth: () => <BasicAuthCard id={id} usernames={appData.basicAuthUsers} />,
    redirects: () => <RedirectsCard id={id} redirects={appData.redirects} />,
    containerPort: () => <ContainerPortCard id={id} containerPort={appData.containerPort} hostPort={appData.domain ? null : appData.hostPort} hostPortBind={appData.hostPortBind} clustered={!!appData.clusterId} />,
    extraPorts: () => <ExtraPortsCard id={id} ports={appData.extraPorts} />,
    networking: () => <NetworkingCard id={id} internalHost={appData.internalHost} containerAlias={appData.containerAlias} networks={appData.networks} locked={appData.networkingLocked} />,
    networkAliases: () => <NetworkAliasesCard id={id} aliases={appData.networkAliases} />,
    preview: () => <PreviewCard id={id} previewEnabled={appData.previewEnabled} domain={appData.domain} excludeKeys={appData.previewExcludeKeys} limit={appData.previewLimit} ttlHours={appData.previewTtlHours} labels={appData.previewLabels} />,
    danger: () => (
      <SectionCard title={t("apps.dangerDeleteTitle")} desc={appData.composeAdopt ? t("apps.dangerDeleteDescAdopted") : t("apps.dangerDeleteDesc")} style={{ borderColor: "var(--c-r)" }}>
        <Btn icon={Trash2} variant="dangerGhost" loading={del.isPending} onClick={() => void confirmAndDelete()}>{t("apps.delete")}</Btn>
      </SectionCard>
    ),
  };

  const rollbackTarget = quickRollbackTarget(deployments);
  // The last deploy failed: its explanation leads the Logs tab, with the page's one primary button in it.
  const failedDep = tab === "logs" && appData.canWrite && !streamActive && deployments[0]?.status === "FAILED" ? deployments[0] : null;
  const failureBox = failedDep ? (
    <DeployFailureBox
      key={failedDep.id}
      app={appData}
      depId={failedDep.id}
      locked={moveLocked}
      lockTitle={lockTitle}
      redeploying={deploy.isPending}
      rollingBack={quickRollback.isPending}
      onRedeploy={() => onDeploy()}
      onRollback={async (target) => { if (await confirm({ body: t("apps.rollbackConfirm"), danger: true })) quickRollback.mutate(target); }}
      logHref={`/apps/${id}/deployments/${failedDep.id}`}
    />
  ) : null;
  // Room under the content for the fixed phone action bar (3 x 44px buttons + padding), so nothing hides behind it.
  // Deploying, starting, stopping and rolling back need their own permission: a role can have it without the configuration.
  const canShip = appData.canWrite || appData.canDeploy;
  // The page has one primary button: that of the box that asks for something, else the header's.
  const boxLeads = !!failedDep || (canShip && !moveLocked && deployments.some((d) => d.status === "QUEUED" && !!d.gate?.some((w) => w.code === "approval") && !d.gate.some((w) => w.code === "commit")));
  const quickBar = isMobile && (canShip || tab !== "logs");
  return (
    <div style={{ padding: "var(--page-pad)", paddingBottom: quickBar ? "calc(84px + env(safe-area-inset-bottom, 0px))" : undefined }}>
      <PageHeader
        breadcrumb={resourceBreadcrumb({ projectId: appData.projectId, projectName: appData.projectName, projectColor, team: teamCrumbFor(appData.teamId), environmentId: appData.environmentId, environmentName: appData.environmentName, name: appData.name, projectsLabel: t("nav.projects"), fallbackLabel: t("nav.apps"), fallbackHref: "/apps" })}
        title={appData.name}
        icon={<AppLogo {...appLogoProps(appData)} size={20} />}
        status={headerStatus}
        badge={<>{appData.isPreview && <PreviewBadge provider={appData.prProvider} n={appData.prNumber} />}<ScopedTeamBadge teamId={appData.teamId} /><PendingChangesBadge id={id} running={appData.status === "RUNNING"} /></>}
        actions={
          canShip ? (
            <>
              {/* One primary (ship code) + a lifecycle group (restart/start, stop) + an overflow menu for
                  the rest (shell, rebuild, rename, clone, delete). Groups 2/3 carry a line on their left (.tg-action-sep), except on a phone, where they wrap. */}
              <div role="group" aria-label={t("apps.actionsDeploy")} style={actionGroup}>
                <Btn
                  icon={appData.status === "NEW" ? Rocket : CloudUpload}
                  variant={primary === "deploy" && !boxLeads ? "primary" : "ghost"}
                  iconTone={primary === "deploy" && !boxLeads ? undefined : "success"}
                  loading={deploy.isPending}
                  disabled={moveLocked}
                  title={moveLocked ? lockTitle : appData.status === "NEW" ? undefined : t("apps.redeployHint")}
                  onClick={() => onDeploy()}
                >
                  {deploy.isPending ? t("apps.deploying") : appData.status === "NEW" ? t("apps.deploy") : t("apps.redeploy")}
                </Btn>
              </div>
              <div role="group" aria-label={t("apps.actionsLifecycle")} className="tg-action-sep" style={actionGroup}>
                {primary === "restart" && (
                  <Btn icon={RotateCw} variant={boxLeads ? "ghost" : "primary"} iconTone="warn" loading={restart.isPending} disabled={moveLocked} title={moveLocked ? lockTitle : t("apps.restartHint")} onClick={() => restart.mutate()}>{restart.isPending ? t("apps.restarting") : t("apps.restart")}</Btn>
                )}
                {primary === "start" && (
                  <Btn icon={Play} variant={boxLeads ? "ghost" : "primary"} iconTone="success" loading={start.isPending} disabled={moveLocked} title={lockTitle} onClick={() => start.mutate()}>{start.isPending ? t("apps.starting") : t("apps.start")}</Btn>
                )}
                <Btn icon={Square} variant="dangerGhost" loading={stop.isPending} disabled={!isRunning || moveLocked} title={lockTitle} onClick={async () => { if (await confirm({ body: t("apps.stopConfirm"), danger: true })) stop.mutate(); }}>{t("apps.stop")}</Btn>
              </div>
              {appData.canWrite && <div role="group" aria-label={t("apps.actionsTools")} className="tg-action-sep" style={actionGroup}>
                <Menu
                  label={t("apps.more")}
                  items={[
                    {
                      key: "shell",
                      label: t("apps.openShell"),
                      icon: Terminal,
                      disabled: !isRunning,
                      title: !isRunning ? t("apps.shellDisabledHint") : undefined,
                      onSelect: () => (appData.source === "COMPOSE" ? setPickerOpen(true) : setShell({ app: id })),
                    },
                    {
                      key: "rebuild",
                      label: appData.source === "COMPOSE" || appData.source === "IMAGE" ? t("apps.pullRedeploy") : t("apps.rebuild"),
                      icon: appData.source === "COMPOSE" || appData.source === "IMAGE" ? CloudDownload : Hammer,
                      tone: "warn",
                      disabled: deploy.isPending || moveLocked,
                      title: moveLocked ? lockTitle : t("apps.forceDeployHint"),
                      onSelect: () => onDeploy({ noCache: true }),
                    },
                    { key: "rename", label: t("apps.rename"), icon: Pencil, onSelect: () => setRenameOpen(true) },
                    ...(appData.composeAdopt ? [] : [{ key: "clone", label: t("apps.clone"), icon: Copy, onSelect: () => setCloneOpen(true) }]),
                    { key: "delete", label: t("apps.delete"), icon: Trash2, danger: true, disabled: moveLocked, title: lockTitle, onSelect: () => void confirmAndDelete() },
                  ]}
                />
              </div>}
            </>
          ) : undefined
        }
      >
        <p className="mono" style={{ color: "var(--c-tx3)", fontSize: 13, margin: 0, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ display: "inline-flex", alignItems: "center", minWidth: 0, maxWidth: "100%" }}>
            <TruncatedValue value={appSourceSummary(appData)} max={64} />
            {appData.hostPort ? ` · :${appData.hostPort}→${appData.containerPort}` : ""}
          </span>
          {appData.source !== "COMPOSE" && (
            <span
              className="tg-cap"
              style={{
                fontFamily: "var(--font)",
                fontSize: 12,
                fontWeight: 600,
                padding: "1px 6px",
                borderRadius: "var(--r1)",
                background: "var(--c-el)",
                color: appData.zeroDowntime ? "var(--c-g)" : "var(--c-tx3)",
                border: "1px solid var(--c-bd)",
              }}
            >
              {appData.zeroDowntime ? t("apps.zeroDowntime") : t("apps.recreateStrategy")}
            </span>
          )}
          <ImageUpdateBadge app={appData} />
        </p>
        {(appData.url || appData.links.length > 1) && (
          <p style={{ margin: "6px 0 0", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            {appData.url && (
              <a href={appData.url} target="_blank" rel="noreferrer" style={{ color: "var(--c-lapis)", fontSize: 13 }}>
                {appData.url} {t("apps.open")}
              </a>
            )}
            {/* Every address (aliases, per-service domains, published ports) for every viewer; one address keeps the plain link above. */}
            <AppLinksMenu links={appData.links} />
          </p>
        )}
      </PageHeader>

      <AppMoveBanner appId={id} teamId={appData.teamId} move={appData.move} canWrite={appData.canWrite} />

      {cloneOpen && (
        <CloneAppModal appId={id} defaultName={`${appData.name} (copy)`} teamId={appData.teamId} currentServerId={appData.serverId} currentEnvironmentId={appData.environmentId} onClose={() => setCloneOpen(false)} />
      )}
      {renameOpen && (
        <RenameModal
          current={appData.name}
          title={t("apps.rename")}
          pending={rename.isPending}
          onClose={() => setRenameOpen(false)}
          onSave={(name) => rename.mutate(name)}
        />
      )}
      {pickerOpen && (
        <ContainerPickerModal
          id={id}
          onClose={() => setPickerOpen(false)}
          onPick={(name) => { setPickerOpen(false); setShell({ app: id, container: name }); }}
        />
      )}
      {shell && (
        <TerminalModal
          target={shell}
          title={t("terminal.containerTitle", { name: appData.name })}
          onClose={() => setShell(null)}
        />
      )}

      <Tabs active={tab} onChange={setTab} tabs={tabDefs} />

      {!appData.isPreview && <DeployGateBox appId={id} canDeploy={canShip} canConfigure={appData.canWrite} locked={moveLocked} />}

      {appData.status === "NEW" && !deployingNow && (
        <div style={{ margin: "14px 0", padding: "12px 14px", border: "1px solid var(--c-bd)", borderLeft: "3px solid var(--c-am)", borderRadius: "var(--r1)", background: "var(--c-sb)", display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: 220 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>{t("apps.notDeployedTitle")}</div>
            <div style={{ fontSize: 12.5, color: "var(--c-tx3)", marginTop: 2 }}>{t("apps.notDeployedBody")}</div>
          </div>
          {appData.canWrite && (
            <Btn variant="ghost" icon={Settings2} onClick={() => goToSection("general")}>{t("apps.tabConfiguration")}</Btn>
          )}
          {canShip && (
            <Btn variant={boxLeads ? "ghost" : "primary"} onClick={() => onDeploy()} disabled={deploy.isPending || moveLocked} title={lockTitle}>{t("apps.deploy")}</Btn>
          )}
        </div>
      )}

      {tab === "overview" && (() => {
        // The merged Overview+Configuration page. The summary is the first sub-nav section; the config
        // groups follow. A COMPOSE app's summary is its compose editor. Read-only users (no config groups)
        // just get the summary, with no sidebar.
        const overviewPanel =
          appData.source === "COMPOSE" && appData.composeFile ? (
            <>
              <ComposeOpenPortsNotice ports={appData.composeOpenPorts} />
              <ComposeEditorCard id={id} composeFile={appData.composeFile} canWrite={appData.canWrite} onDeploy={() => deploy.mutate(undefined)} />
              {!appData.composeAdopt && <ProxyLabelsToggle id={id} allow={appData.allowProxyLabels} framed />}
            </>
          ) : appData.source === "COMPOSE" && appData.composePath && !appData.canWrite ? (
            // Read-only users have no config groups, so surface the git source here; writers edit it in the
            // Build group's source card instead (and get the normal overview).
            <GitComposeSourceCard app={appData} />
          ) : (
            <>
              <HealthSilentNotice at={appData.healthSilentAt} onOpen={appData.canWrite ? () => goToSection("health-resources") : undefined} />
              <AppOverview app={appData} deployments={deployments} />
              {appData.composeAdopt && <AdoptedStackCard adopt={appData.composeAdopt} appId={id} canWrite={appData.canWrite} />}
              {appData.source === "COMPOSE" && appData.composePath && appData.canWrite && <ComposePreviewPanel id={id} />}
              {appData.imageUpdate && (
                <ImageUpdateCard app={appData} canWrite={appData.canWrite} canDeploy={appData.canDeploy} onRedeploy={() => onDeploy({ noCache: true })} />
              )}
              <AppImageScanCard id={id} onRebuild={appData.canDeploy ? () => onDeploy({ noCache: true }) : undefined} />
            </>
          );
        if (!appData.canWrite) return overviewPanel;
        return (
          <>
            <ConfigLayout
              navLabel={t("apps.cfgNavLabel")}
              active={activeSection}
              onChange={setSection}
              groups={[
                { key: "overview", label: t("apps.cfgGroupOverview"), icon: LayoutDashboard, content: lockedContent(<>{overviewPanel}<AppIconCard app={appData} onChanged={() => { invalidate(); qc.invalidateQueries({ queryKey: ["apps"] }); }} /></>) },
                ...configGroups.map((g) => ({
                  key: g.key,
                  label: t(g.labelKey),
                  icon: CONFIG_GROUP_ICONS[g.key],
                  content: lockedContent(g.cardIds.map((cid) => <Fragment key={cid}>{renderConfigCard[cid]()}</Fragment>)),
                })),
              ]}
            />
            {exposeOpen && (
              <ExposeModal appId={id} current={appData.exposeMode} currentDomain={appData.domain} onClose={() => setExposeOpen(false)} />
            )}
          </>
        );
      })()}

      {tab === "deployments" && (
        <DeploymentsTab
          app={appData}
          deployments={deployments}
          cancelPending={cancelDeploy.isPending}
          deployPending={deploy.isPending}
          onDeploy={() => onDeploy()}
          onCancel={(did) => cancelDeploy.mutate(did)}
        />
      )}
      {tab === "deployments" && <ArchivedDeployments appId={id} />}

      {tab === "metrics" && <MetricsTab id={id} events={deployEvents} />}

      {tab === "analytics" && <AnalyticsTab app={appData} />}

      {tab === "logs" && (
        <LogsTab id={id} canWrite={appData.canWrite} isCompose={appData.source === "COMPOSE"} clustered={!!appData.clusterId} neverDeployed={appData.status === "NEW"} appName={appData.name} services={logServices} streamActive={streamActive} liveLines={live.lines} lastDeployLog={lastDep?.logs} failure={failureBox} />
      )}

      {tab === "observe" && appData.canWrite && <ObserveTab app={appData} />}

      {tab === "files" && appData.canWrite && <FilesTab id={id} app={appData} />}

      {quickBar && (
        <AppQuickActions
          canWrite={canShip}
          running={isRunning}
          locked={moveLocked}
          lockTitle={lockTitle}
          restartPending={restart.isPending}
          rollbackPending={quickRollback.isPending}
          canRollback={rollbackTarget !== null}
          onRestart={() => restart.mutate()}
          onRollback={async () => { if (rollbackTarget && (await confirm({ body: t("apps.rollbackConfirm"), danger: true }))) quickRollback.mutate(rollbackTarget); }}
          onLogs={() => setTab("logs")}
        />
      )}
    </div>
  );
}
