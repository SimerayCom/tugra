"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, ExternalLink, X } from "lucide-react";
import { useToast } from "../../../../components/toast";
import { useConfirm } from "../../../../components/confirm";
import { CopyBtn } from "../../../../components/copy-row";
import { Select } from "../../../../components/form";
import { Badge, Btn, SectionCard } from "../../../../components/ui";
import { useUnsavedChanges } from "../../../../hooks/useUnsavedChanges";
import { useT } from "../../../../i18n/provider";
import { api, ApiError } from "../../../../lib/api";
import { duplicateKeys, invalidKeys } from "../../../../lib/dotenv";
import { gitUrlHost, isSshGitUrl } from "../../../../lib/git-host";
import { gitWebUrls } from "../../../../lib/git-web-url";
import { sourceKindLabel } from "../../../../lib/source-kind";
import { INLINE_DOCKERFILE_MAX, inlineDockerfileBytes, inlineDockerfileProblem } from "../../../../lib/inline-dockerfile";
import { aliasRefPreview, registryRefPreview, validatePushName, validateTagTemplate } from "../../../../lib/push-ref";
import { type AppSource, type BuildType, type SourceCommitMode } from "../../../../lib/types";
import { BUILD_TYPE_LABEL, envField, normalizeBaseDir } from "./app-detail-shared";

/** Edit a git-sourced app's watch paths: one glob per line (leading `!` = exclude). Empty = deploy on every
 *  push. When set, only a push that touches a matching file triggers a deploy (monorepo-friendly). */
export function WatchPathsCard({ id, watchPaths }: { id: string; watchPaths: string[] }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState(watchPaths.join("\n"));
  useEffect(() => { setText(watchPaths.join("\n")); }, [watchPaths]);
  const parse = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
  const dirty = parse(text).join("\n") !== watchPaths.join("\n");
  const save = useMutation({
    mutationFn: () => api.setAppWatchPaths(id, parse(text)),
    onSuccess: () => { toast(t("apps.saved"), "success"); return qc.invalidateQueries({ queryKey: ["app", id] }); },
    onError: (e) => toast(e instanceof Error ? e.message : t("apps.sourceSaveFailed"), "error"),
  });
  useUnsavedChanges(dirty && !save.isPending);
  return (
    <SectionCard title={t("apps.watchPaths")} desc={t("apps.watchPathsDesc")}>
      <textarea
        className="mono"
        value={text}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        placeholder={"apps/api/**\npackages/shared/**\n!**/*.md"}
        aria-label={t("apps.watchPaths")}
        style={{ width: "100%", minHeight: 96, maxHeight: 240, resize: "vertical", fontSize: 12, lineHeight: 1.5, color: "var(--c-tx)", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 10, boxSizing: "border-box" }}
      />
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
        <Btn onClick={() => save.mutate()} disabled={save.isPending || !dirty}>{t("apps.save")}</Btn>
      </div>
    </SectionCard>
  );
}

const NO_SOURCE = "__none__"; // Select sentinel for "no linked Git provider" (the form Select has no null option value)

// Edit WHERE the app's code/image comes from, after create. GIT -> repo URL + branch; IMAGE -> image ref.
// (Git credentials themselves live in the Credentials card.) Applies on the next deploy; a host change that
// resets a stored credential is reported back as a warning.
export function SourceCard({ id, source, gitUrl, gitBranch, gitCommit, image, composePath, gitSubmodules = false, gitSourceId, teamId, hasGitToken, isPreview }: { id: string; gitSubmodules?: boolean; source: AppSource; gitUrl: string | null; gitBranch: string | null; gitCommit: string | null; image: string | null; composePath: string | null; gitSourceId: string | null; teamId: string; hasGitToken: boolean; isPreview: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const [url, setUrl] = useState(gitUrl ?? "");
  const [branch, setBranch] = useState(gitBranch ?? "");
  const [commit, setCommit] = useState(gitCommit ?? "");
  const [img, setImg] = useState(image ?? "");
  const [path, setPath] = useState(composePath ?? "docker-compose.yml");
  const [submodules, setSubmodules] = useState(gitSubmodules);
  // A COMPOSE-from-git app (composePath set) edits its repo/branch/path here, like a GIT app plus the path.
  const isGitCompose = source === "COMPOSE" && composePath != null;
  const gitLike = source === "GIT" || isGitCompose;
  const dirty = gitLike
    ? url.trim() !== (gitUrl ?? "") || branch.trim() !== (gitBranch ?? "") || commit.trim() !== (gitCommit ?? "") || (isGitCompose && (path.trim() !== (composePath ?? "") || submodules !== gitSubmodules))
    : img.trim() !== (image ?? "");
  const save = useMutation({
    mutationFn: () =>
      gitLike
        ? api.setAppSource(id, {
            gitUrl: url.trim(),
            ...(branch.trim() ? { gitBranch: branch.trim() } : {}),
            gitCommit: commit.trim() || null, // empty → unpin (deploy branch HEAD); else pin to this SHA
            ...(isGitCompose && path.trim() ? { composePath: path.trim() } : {}),
            ...(isGitCompose && submodules !== gitSubmodules ? { gitSubmodules: submodules } : {}),
          })
        : api.setAppSource(id, { image: img.trim() }),
    onSuccess: (res) => {
      for (const w of res.warnings ?? []) toast(t(`apps.sourceWarn_${w}`), "info");
      return qc.invalidateQueries({ queryKey: ["app", id] }); // returned: isPending covers the refetch
    },
    meta: { successMessage: t("apps.saved") },
    onError: (e) => toast(e instanceof Error ? e.message : t("apps.sourceSaveFailed"), "error"),
  });
  useUnsavedChanges(dirty && !save.isPending);

  // Git provider link: independent of the URL/branch form (its own mutation, so it never touches `dirty`).
  // Previews inherit their parent's source, and image / pasted-compose apps have no repository to authenticate.
  const showProvider = gitLike && !isPreview;
  const { data: allSources } = useQuery({ queryKey: ["gitSources"], queryFn: () => api.listGitSources(), enabled: showProvider });
  const [pickedSource, setPickedSource] = useState<string | null>(null); // optimistic value while the change is in flight
  const link = useMutation({
    mutationFn: (next: string | null) => api.setAppSource(id, { gitSourceId: next }),
    onSuccess: (res, next) => {
      for (const w of res.warnings ?? []) toast(t(`apps.sourceWarn_${w}`), "info");
      toast(t(next ? "apps.sourceProviderLinkedToast" : "apps.sourceProviderUnlinkedToast"), "success");
      return qc.invalidateQueries({ queryKey: ["app", id] }).finally(() => setPickedSource(null));
    },
    onError: (e) => {
      setPickedSource(null); // revert the select to the saved link
      toast(e instanceof Error ? e.message : t("apps.sourceSaveFailed"), "error");
    },
  });
  const pickSource = (value: string) => {
    const next = value === NO_SOURCE ? null : value;
    if (next === gitSourceId) return;
    setPickedSource(value);
    link.mutate(next);
  };

  return (
    <SectionCard title={t("apps.source")} desc={t("apps.sourceDesc")}>
      {gitLike ? (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <input style={{ ...envField, flex: "1 1 320px" }} placeholder={t("apps.sourceGitUrl")} value={url} onChange={(e) => setUrl(e.target.value)} aria-label={t("apps.sourceGitUrl")} />
          <input style={{ ...envField, width: 180 }} placeholder={t("apps.sourceBranch")} value={branch} onChange={(e) => setBranch(e.target.value)} aria-label={t("apps.sourceBranch")} />
          <input className="mono" style={{ ...envField, width: 180 }} placeholder={t("apps.sourceCommit")} value={commit} onChange={(e) => setCommit(e.target.value)} aria-label={t("apps.sourceCommit")} />
          {isGitCompose && (
            <input style={{ ...envField, flex: "1 1 240px" }} placeholder={t("apps.composePath")} value={path} onChange={(e) => setPath(e.target.value)} aria-label={t("apps.composePath")} />
          )}
        </div>
      ) : (
        <input style={{ ...envField, width: "100%" }} placeholder={t("apps.sourceImage")} value={img} onChange={(e) => setImg(e.target.value)} aria-label={t("apps.sourceImage")} />
      )}
      {isGitCompose && !isPreview && <BuildToggle checked={submodules} onChange={setSubmodules} label={t("apps.buildGitSubmodules")} hint={t("apps.buildGitSubmodulesHint")} />}
      {showProvider && (() => {
        // Offer only this team's sources whose credential host matches the SAVED repo host; the currently linked
        // source is always listed (even when incompatible, or not visible to this viewer) so it can be seen and unlinked.
        const ssh = isSshGitUrl(gitUrl);
        const host = gitUrlHost(gitUrl);
        const teamSources = (allSources ?? []).filter((s) => s.teamId === teamId || (s.sharedAllTeams === true && s.canWrite));
        const linked = gitSourceId ? teamSources.find((s) => s.id === gitSourceId) ?? null : null;
        const options = [
          { value: NO_SOURCE, label: t("apps.sourceProviderNone") },
          ...teamSources.filter((s) => s.id === gitSourceId || (host != null && s.cloneHost === host)).map((s) => ({ value: s.id, label: `${s.name} · ${sourceKindLabel(s.kind, t)}` })),
          ...(gitSourceId && !linked && allSources ? [{ value: gitSourceId, label: t("apps.sourceProviderMissing") }] : []),
        ];
        const value = pickedSource ?? gitSourceId ?? NO_SOURCE;
        return (
          <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid var(--c-bd)" }}>
            <label style={{ display: "block" }}>
              <span style={{ display: "block", fontSize: 12, color: "var(--c-tx2)", marginBottom: 6 }}>{t("apps.sourceProvider")}</span>
              <Select value={value} onChange={pickSource} options={options} ariaLabel={t("apps.sourceProvider")} disabled={link.isPending || (ssh && !gitSourceId)} />
            </label>
            {gitSourceId ? (
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 8, fontSize: 12, color: "var(--c-tx3)" }}>
                {linked && <><span>{t("apps.sourceProviderLinked", { name: linked.name })}</span><Badge tone="lapis">{sourceKindLabel(linked.kind, t)}</Badge></>}
                <span>{t("apps.sourceProviderPrecedence")}</span>
                <Btn variant="ghost" onClick={() => pickSource(NO_SOURCE)} disabled={link.isPending}>{t("apps.sourceProviderUnlink")}</Btn>
              </div>
            ) : (
              <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8, lineHeight: 1.5 }}>
                {ssh ? t("apps.sourceProviderSsh") : t("apps.sourceProviderHint")}
                {hasGitToken && !ssh ? <> {t("apps.sourceProviderTokenStored")}</> : null}
              </div>
            )}
          </div>
        );
      })()}
      <div style={{ display: "flex", gap: 14, marginTop: 10, alignItems: "center", flexWrap: "wrap" }}>
        {gitLike && (() => {
          // Links reflect the SAVED source (props), not unsaved edits in the inputs.
          const web = gitWebUrls(gitUrl, gitCommit);
          return (
            <>
              {web.repo && (
                <a href={web.repo} target="_blank" rel="noopener noreferrer" style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, color: "var(--c-lapis)" }}>
                  <ExternalLink size={13} aria-hidden /> {t("apps.sourceOpenRepo")}
                </a>
              )}
              {web.commit && (
                <a href={web.commit} target="_blank" rel="noopener noreferrer" style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, color: "var(--c-lapis)" }}>
                  <ExternalLink size={13} aria-hidden /> {t("apps.sourceOpenCommit")}
                </a>
              )}
            </>
          );
        })()}
        <div style={{ flex: 1 }} />
        <Btn onClick={() => save.mutate()} disabled={save.isPending || !dirty || (gitLike ? !url.trim() : !img.trim())}>{t("apps.save")}</Btn>
      </div>
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.sourceRedeploy")}</div>}
    </SectionCard>
  );
}

export function BuildSettingsCard({ id, buildType, dockerfilePath, dockerBuildTarget, inlineDockerfile = null, baseDirectory, buildCommand, outputDir, nixpacksInstallCmd, nixpacksBuildCmd, nixpacksStartCmd, gitSubmodules, gitLfs, gitShallowClone, disableBuildCache, injectEnvAsBuildArgs, sourceCommitMode }: { id: string; buildType: BuildType; dockerfilePath: string | null; dockerBuildTarget: string | null; inlineDockerfile?: string | null; baseDirectory: string | null; buildCommand: string | null; outputDir: string | null; nixpacksInstallCmd: string | null; nixpacksBuildCmd: string | null; nixpacksStartCmd: string | null; gitSubmodules: boolean; gitLfs: boolean; gitShallowClone: boolean; disableBuildCache: boolean; injectEnvAsBuildArgs: boolean; sourceCommitMode: SourceCommitMode }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const [type, setType] = useState<BuildType>(buildType);
  const [dockerfile, setDockerfile] = useState(dockerfilePath ?? "");
  const [target, setTarget] = useState(dockerBuildTarget ?? "");
  // Dockerfile source: the repository file, or inline text (stored on the app, written outside the clone at deploy).
  const [inlineOn, setInlineOn] = useState(!!inlineDockerfile);
  const [inlineText, setInlineText] = useState(inlineDockerfile ?? "");
  const inlineBytes = inlineDockerfileBytes(inlineText);
  const inlineProblem = inlineOn && type === "DOCKERFILE" ? inlineDockerfileProblem(inlineText) : null;
  const [base, setBase] = useState(baseDirectory ?? "");
  const [cmd, setCmd] = useState(buildCommand ?? "");
  const [out, setOut] = useState(outputDir ?? "");
  const [nixInstall, setNixInstall] = useState(nixpacksInstallCmd ?? "");
  const [nixBuild, setNixBuild] = useState(nixpacksBuildCmd ?? "");
  const [nixStart, setNixStart] = useState(nixpacksStartCmd ?? "");
  const [submodules, setSubmodules] = useState(gitSubmodules);
  const [lfs, setLfs] = useState(gitLfs);
  const [shallow, setShallow] = useState(gitShallowClone);
  const [noCache, setNoCache] = useState(disableBuildCache);
  const [inject, setInject] = useState(injectEnvAsBuildArgs);
  const [commitMode, setCommitMode] = useState<SourceCommitMode>(sourceCommitMode);
  const save = useMutation({
    mutationFn: () =>
      api.setAppBuild(id, {
        buildType: type,
        // Always sent (replace semantics): a monorepo base applies to every build type.
        baseDirectory: normalizeBaseDir(base),
        ...(type === "DOCKERFILE" ? { dockerfilePath: dockerfile.trim() || null, dockerBuildTarget: target.trim() || null, ...(inlineOn ? { inlineDockerfile: inlineText } : {}) } : {}), // inline omitted = cleared (replace semantics)
        ...(type === "STATIC" ? { buildCommand: cmd.trim() || null, outputDir: out.trim() || null } : {}),
        ...(type === "NIXPACKS" ? { nixpacksInstallCmd: nixInstall.trim() || null, nixpacksBuildCmd: nixBuild.trim() || null, nixpacksStartCmd: nixStart.trim() || null } : {}),
        // Git/build behaviour: always sent. Railpack has no cache-bypass and env build-args are Dockerfile-only,
        // so those two are forced off for a type that cannot honour them (the server refuses `true` there).
        gitSubmodules: submodules,
        gitLfs: lfs,
        gitShallowClone: shallow,
        sourceCommitMode: commitMode,
        disableBuildCache: type === "RAILPACK" ? false : noCache,
        injectEnvAsBuildArgs: type === "DOCKERFILE" && inject,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
    onError: (e) => toast(e instanceof Error ? e.message : t("apps.buildSaveFailed"), "error"),
  });

  return (
    <SectionCard title={t("apps.buildSettings")} desc={t("apps.buildSettingsDesc")}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <select style={{ ...envField, width: 200 }} value={type} onChange={(e) => setType(e.target.value as BuildType)} aria-label={t("apps.buildSettings")}>
          {(["NIXPACKS", "DOCKERFILE", "STATIC", "RAILPACK", "HEROKU"] as BuildType[]).map((v) => (
            <option key={v} value={v}>{t(`apps.${BUILD_TYPE_LABEL[v]}`)}</option>
          ))}
        </select>
        {/* Monorepo base directory — applies to every build type, so it sits before the type-specific inputs. */}
        <input style={{ ...envField, flex: "1 1 200px" }} placeholder={t("apps.buildBaseDirectory")} value={base} onChange={(e) => setBase(e.target.value)} aria-label={t("apps.buildBaseDirectory")} />
        {type === "DOCKERFILE" && (
          <>
            <input style={{ ...envField, flex: "1 1 240px" }} placeholder={t("apps.buildDockerfilePath")} value={dockerfile} onChange={(e) => setDockerfile(e.target.value)} disabled={inlineOn} aria-label={t("apps.buildDockerfilePath")} />
            <input style={{ ...envField, width: 160 }} placeholder={t("apps.buildTarget")} value={target} onChange={(e) => setTarget(e.target.value)} aria-label={t("apps.buildTarget")} />
          </>
        )}
        {type === "STATIC" && (
          <>
            <input style={{ ...envField, flex: "1 1 240px" }} placeholder={t("apps.buildCommand")} value={cmd} onChange={(e) => setCmd(e.target.value)} aria-label={t("apps.buildCommand")} />
            <input style={{ ...envField, width: 160 }} placeholder={t("apps.outputDir")} value={out} onChange={(e) => setOut(e.target.value)} aria-label={t("apps.outputDir")} />
          </>
        )}
        {type === "NIXPACKS" && (
          <>
            <input style={{ ...envField, flex: "1 1 200px" }} placeholder={t("apps.nixpacksInstallCmd")} value={nixInstall} onChange={(e) => setNixInstall(e.target.value)} aria-label={t("apps.nixpacksInstallCmd")} />
            <input style={{ ...envField, flex: "1 1 200px" }} placeholder={t("apps.nixpacksBuildCmd")} value={nixBuild} onChange={(e) => setNixBuild(e.target.value)} aria-label={t("apps.nixpacksBuildCmd")} />
            <input style={{ ...envField, flex: "1 1 200px" }} placeholder={t("apps.nixpacksStartCmd")} value={nixStart} onChange={(e) => setNixStart(e.target.value)} aria-label={t("apps.nixpacksStartCmd")} />
          </>
        )}
        <Btn onClick={() => save.mutate()} disabled={save.isPending || !!inlineProblem}>{t("apps.save")}</Btn>
      </div>
      {type === "DOCKERFILE" && (
        <div style={{ marginTop: 10 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 13, color: "var(--c-tx)" }}>
            {t("apps.buildDockerfileSource")}
            <select style={{ ...envField, width: 200 }} value={inlineOn ? "inline" : "repo"} onChange={(e) => setInlineOn(e.target.value === "inline")} aria-label={t("apps.buildDockerfileSource")}>
              <option value="repo">{t("apps.buildDockerfileSourceRepo")}</option>
              <option value="inline">{t("apps.buildDockerfileSourceInline")}</option>
            </select>
          </label>
          {inlineOn && (
            <div style={{ marginTop: 8 }}>
              <textarea
                className="mono"
                value={inlineText}
                spellCheck={false}
                onChange={(e) => setInlineText(e.target.value)}
                aria-label={t("apps.buildInlineDockerfile")}
                aria-invalid={!!inlineProblem && inlineText !== ""}
                placeholder={"FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\nCMD [\"npm\", \"start\"]"}
                style={{ width: "100%", minHeight: 160, maxHeight: 420, resize: "vertical", fontSize: 12, lineHeight: 1.5, color: "var(--c-tx)", background: "var(--c-el)", border: `1px solid ${inlineProblem && inlineText !== "" ? "var(--c-r)" : "var(--c-bd)"}`, borderRadius: "var(--r1)", padding: 10, boxSizing: "border-box" }}
              />
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: 11, color: inlineBytes > INLINE_DOCKERFILE_MAX ? "var(--c-r)" : "var(--c-tx3)", marginTop: 4 }}>
                <span>{t("apps.buildInlineDockerfileHint")}</span>
                <span>{t("apps.buildInlineBytes", { used: inlineBytes, max: INLINE_DOCKERFILE_MAX })}</span>
              </div>
              <div style={{ fontSize: 11, color: "var(--c-tx3)", marginTop: 4 }}>{t("apps.buildInlineOverrides")}</div>
              {inlineProblem && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginTop: 4 }}>{t(inlineProblem === "too_large" ? "apps.buildInlineTooLarge" : "apps.buildInlineInvalid")}</div>}
            </div>
          )}
        </div>
      )}
      {type === "NIXPACKS" && <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: "8px 0 0" }}>{t("apps.nixpacksCmdHint")}</p>}
      {/* Git group — how the repository is fetched. */}
      <div style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", margin: "16px 0 6px" }}>{t("apps.buildGitSection")}</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <BuildToggle checked={shallow} onChange={setShallow} label={t("apps.buildGitShallow")} hint={t("apps.buildGitShallowHint")} />
        <BuildToggle checked={submodules} onChange={setSubmodules} label={t("apps.buildGitSubmodules")} hint={t("apps.buildGitSubmodulesHint")} />
        <BuildToggle checked={lfs} onChange={setLfs} label={t("apps.buildGitLfs")} hint={t("apps.buildGitLfsHint")} />
      </div>
      {/* Build group — cache, env injection, deployed-commit variable. */}
      <div style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", margin: "16px 0 6px" }}>{t("apps.buildOptionsSection")}</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <BuildToggle
          checked={type === "RAILPACK" ? false : noCache}
          onChange={setNoCache}
          disabled={type === "RAILPACK"}
          label={t("apps.buildDisableCache")}
          hint={t(type === "RAILPACK" ? "apps.buildDisableCacheRailpack" : "apps.buildDisableCacheHint")}
        />
        <BuildToggle
          checked={type === "DOCKERFILE" && inject}
          onChange={setInject}
          disabled={type !== "DOCKERFILE"}
          label={t("apps.buildInjectEnv")}
          hint={t("apps.buildInjectEnvHint")}
        />
        {type === "DOCKERFILE" && inject && <div role="alert" style={{ fontSize: 12, color: "var(--c-am)" }}>{t("apps.buildInjectEnvWarn")}</div>}
        <label style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 13, color: "var(--c-tx)" }}>
          {t("apps.buildSourceCommit")}
          <select style={{ ...envField, width: 160 }} value={commitMode} onChange={(e) => setCommitMode(e.target.value as SourceCommitMode)} aria-label={t("apps.buildSourceCommit")}>
            <option value="OFF">{t("apps.buildSourceCommitOff")}</option>
            <option value="RUNTIME">{t("apps.buildSourceCommitRuntime")}</option>
            <option value="BUILD">{t("apps.buildSourceCommitBuild")}</option>
          </select>
        </label>
        <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: 0 }}>{t("apps.buildSourceCommitHint")}</p>
        {commitMode === "BUILD" && (
          <div role="note" style={{ fontSize: 12, color: "var(--c-am)" }}>{t(type === "STATIC" ? "apps.buildSourceCommitStaticNote" : type === "DOCKERFILE" ? "apps.buildSourceCommitBuildNote" : "apps.buildSourceCommitBuildEnvNote")}</div>
        )}
      </div>
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.sourceRedeploy")}</div>}
    </SectionCard>
  );
}

/** One labelled checkbox with a one-line hint underneath (Build settings: git + build behaviour toggles). */
function BuildToggle({ checked, onChange, disabled, label, hint }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string; hint: string }) {
  return (
    <div>
      <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: disabled ? "var(--c-tx3)" : "var(--c-tx)" }}>
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        {label}
      </label>
      <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: "2px 0 0 22px" }}>{hint}</p>
    </div>
  );
}

export function BuildArgsCard({ id, source, buildType }: { id: string; source?: string; buildType?: string | null }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  // only a Dockerfile build can mount a secret, so only there can a build arg move to Build secrets
  const canMove = source === "GIT" && buildType === "DOCKERFILE";
  const { data: args } = useQuery({ queryKey: ["appBuildArgs", id], queryFn: () => api.getAppBuildArgs(id) });
  const [rows, setRows] = useState<{ key: string; value: string }[]>([]);
  useEffect(() => {
    if (args) setRows(Object.entries(args).map(([key, value]) => ({ key, value })));
  }, [args]);

  const save = useMutation({
    mutationFn: () => {
      const map: Record<string, string> = {};
      for (const r of rows) if (r.key.trim()) map[r.key.trim()] = r.value;
      return api.setAppBuildArgs(id, map);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["appBuildArgs", id] });
      qc.invalidateQueries({ queryKey: ["app", id] });
    },
  });
  const setRow = (i: number, patch: Partial<{ key: string; value: string }>) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const dups = duplicateKeys(rows);
  const dupSet = new Set(dups);
  const invalid = invalidKeys(rows);
  // A build ARG lands in `docker history`; a key that looks like a credential belongs in Build secrets instead.
  const sensitive = rows.map((r) => r.key.trim()).filter((k) => k && looksSensitiveKey(k));
  // what is saved (not what is being typed) is what moves
  const storedSensitive = Object.keys(args ?? {}).filter((k) => sensitive.includes(k));
  const move = useMutation({
    mutationFn: () => api.moveAppBuildArgsToSecrets(id, storedSensitive),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["appBuildArgs", id] });
      qc.invalidateQueries({ queryKey: ["appBuildSecrets", id] });
      toast(t("apps.buildArgsMoved"), "success");
    },
  });
  const askMove = async () => {
    const keys = storedSensitive.join(", ");
    const example = `RUN --mount=type=secret,id=${storedSensitive[0]} … (the value is in /run/secrets/${storedSensitive[0]})`;
    if (await confirm({ title: t("apps.buildArgsMoveTitle", { keys }), body: t("apps.buildArgsMoveBody", { example }), confirmLabel: t("apps.buildArgsMoveConfirm") })) move.mutate();
  };

  return (
    <SectionCard title={t("apps.buildArgs")} desc={t("apps.buildArgsDesc")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {rows.map((r, i) => {
          const isDup = !!r.key.trim() && dupSet.has(r.key.trim());
          return (
            <div key={i} style={{ display: "flex", gap: 6 }}>
              <input style={{ ...envField, width: 200, ...(isDup ? { borderColor: "var(--c-r)" } : {}) }} placeholder={t("apps.envKey")} value={r.key} onChange={(e) => setRow(i, { key: e.target.value })} aria-invalid={isDup} aria-label={t("apps.envKey")} />
              <input style={{ ...envField, flex: 1 }} placeholder={t("apps.envValue")} value={r.value} onChange={(e) => setRow(i, { value: e.target.value })} aria-label={t("apps.envValue")} />
              <button aria-label={t("common.remove")} onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))} style={{ ...envField, cursor: "pointer", color: "var(--c-r)", display: "inline-flex", alignItems: "center", justifyContent: "center" }}><X size={14} /></button>
            </div>
          );
        })}
      </div>
      {dups.length > 0 && <div style={{ fontSize: 12, color: "var(--c-r)", marginTop: 8 }}>{t("apps.envDupWarning", { keys: dups.join(", ") })}</div>}
      {invalid.length > 0 && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.envInvalidWarning", { keys: invalid.join(", ") })}</div>}
      {sensitive.length > 0 && (
        <div role="status" style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span>{t("apps.buildArgsSensitive", { keys: sensitive.join(", ") })}</span>
          {canMove && storedSensitive.length > 0 && (
            <Btn variant="ghost" onClick={askMove} loading={move.isPending} disabled={move.isPending}>{t("apps.buildArgsMoveToSecrets")}</Btn>
          )}
        </div>
      )}
      <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
        <Btn variant="ghost" onClick={() => setRows((rs) => [...rs, { key: "", value: "" }])}>{t("apps.buildArgsAdd")}</Btn>
        <div style={{ flex: 1 }} />
        <Btn onClick={() => save.mutate()} disabled={save.isPending || dups.length > 0}>{t("apps.save")}</Btn>
      </div>
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.buildArgsRedeploy")}</div>}
    </SectionCard>
  );
}

export function DeploySettingsCard({ id, deployStrategy, rollbackOnFailure, imagesToKeep, postCutoverSoakSec, stopGracePeriodSec, drainSec, clustered = false, zeroDowntime = true, healthInterval = null }: { id: string; deployStrategy: string; rollbackOnFailure: boolean; imagesToKeep: number | null; postCutoverSoakSec: number; stopGracePeriodSec: number | null; drainSec: number | null; clustered?: boolean; zeroDowntime?: boolean; healthInterval?: number | null }) {
  const t = useT();
  const qc = useQueryClient();
  const [strategy, setStrategy] = useState<"ROLLING" | "RECREATE">(deployStrategy === "RECREATE" ? "RECREATE" : "ROLLING");
  const [rollback, setRollback] = useState(rollbackOnFailure);
  const [keep, setKeep] = useState(imagesToKeep == null ? "" : String(imagesToKeep)); // blank = default (5)
  const [soak, setSoak] = useState(String(postCutoverSoakSec)); // 0 shows "0" (off); blank still saves as 0
  const [grace, setGrace] = useState(stopGracePeriodSec == null ? "" : String(stopGracePeriodSec)); // blank = Docker default (10s)
  const [drain, setDrain] = useState(drainSec ? String(drainSec) : ""); // blank = off
  // Soak hint lines (role="status"): the soak only runs for a zero-downtime rolling deploy, and a window shorter than 3
  // health-check intervals can never trip a revert (the hub reverts after 3 consecutive failed probes).
  const soakSec = soak.trim() === "" ? 0 : Number(soak);
  const soakProbes = Math.floor(soakSec / Math.max(1, healthInterval ?? 3));
  const soakHints: string[] =
    !zeroDowntime || clustered
      ? [t("apps.postCutoverSoakInactive")]
      : soakSec > 0
        ? [t("apps.postCutoverSoakProbes", { count: soakProbes }), ...(soakProbes < 3 ? [t("apps.postCutoverSoakCannotTrip", { sec: soakSec })] : [])]
        : [];
  const save = useMutation({
    mutationFn: () =>
      api.setAppDeploySettings(id, {
        deployStrategy: strategy,
        rollbackOnFailure: rollback,
        imagesToKeep: keep.trim() === "" ? null : Number(keep),
        postCutoverSoakSec: soak.trim() === "" ? 0 : Number(soak),
        // Swarm apps don't take these (the hub refuses a non-null value), so a clustered app never sends them.
        ...(clustered ? {} : { stopGracePeriodSec: grace.trim() === "" ? null : Number(grace), drainSec: drain.trim() === "" ? null : Number(drain) }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });

  return (
    <SectionCard title={t("apps.deploySettings")} desc={t("apps.deploySettingsDesc")}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <select style={{ ...envField, width: 220 }} value={strategy} onChange={(e) => setStrategy(e.target.value as "ROLLING" | "RECREATE")} aria-label={t("apps.deployStrategy")}>
          {(["ROLLING", "RECREATE"] as const).map((v) => (
            <option key={v} value={v}>{t(`apps.deployStrategy_${v}`)}</option>
          ))}
        </select>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--c-tx)" }}>
          <input type="checkbox" checked={rollback} onChange={(e) => setRollback(e.target.checked)} />
          {t("apps.rollbackOnFailure")}
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--c-tx)" }}>
          {t("apps.imagesToKeep")}
          <input type="number" min={1} max={20} placeholder="5" style={{ ...envField, width: 72 }} value={keep} onChange={(e) => setKeep(e.target.value)} aria-label={t("apps.imagesToKeep")} />
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--c-tx)" }}>
          {t("apps.postCutoverSoak")}
          <input type="number" min={0} max={600} placeholder="0" style={{ ...envField, width: 72 }} value={soak} onChange={(e) => setSoak(e.target.value)} aria-label={t("apps.postCutoverSoak")} />
        </label>
        {!clustered && (
          <>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--c-tx)" }}>
              {t("apps.stopGracePeriod")}
              <input type="number" min={1} max={3600} placeholder="10" style={{ ...envField, width: 72 }} value={grace} onChange={(e) => setGrace(e.target.value)} aria-label={t("apps.stopGracePeriod")} />
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--c-tx)" }}>
              {t("apps.drainSeconds")}
              <input type="number" min={0} max={300} placeholder="0" style={{ ...envField, width: 72 }} value={drain} onChange={(e) => setDrain(e.target.value)} aria-label={t("apps.drainSeconds")} />
            </label>
          </>
        )}
        <Btn onClick={() => save.mutate()} disabled={save.isPending}>{t("apps.save")}</Btn>
      </div>
      <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8 }}>{t("apps.imagesToKeepDesc")}</div>
      <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8 }}>{t("apps.postCutoverSoakDesc")}</div>
      {soakHints.map((h) => (
        <div key={h} role="status" style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{h}</div>
      ))}
      {!clustered && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8 }}>{t("apps.stopGracePeriodHint")}</div>}
      {!clustered && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8 }}>{t("apps.drainSecondsHint")}</div>}
      {!rollback && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8 }}>{t("apps.rollbackOnFailureDesc")}</div>}
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.envRedeploy")}</div>}
    </SectionCard>
  );
}

export function BuildConfigCard({ id, teamId, registryId, pushToRegistry, buildServerId, source = "IMAGE", gitBranch = null, pushImageName = null, pushImageTag = null }: { id: string; teamId: string; registryId: string | null; pushToRegistry: boolean; buildServerId: string | null; source?: AppSource; gitBranch?: string | null; pushImageName?: string | null; pushImageTag?: string | null }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const { data: registries = [] } = useQuery({ queryKey: ["registries"], queryFn: () => api.listRegistries() });
  const { data: servers = [] } = useQuery({ queryKey: ["servers"], queryFn: () => api.listServers() });
  const teamRegistries = registries.filter((r) => r.teamId === teamId);
  const buildServers = servers.filter((s) => s.teamId === teamId && s.status === "ONLINE");
  const [reg, setReg] = useState(registryId ?? "");
  const [push, setPush] = useState(pushToRegistry);
  const [buildServer, setBuildServer] = useState(buildServerId ?? "");
  const [name, setName] = useState(pushImageName ?? "");
  const [tag, setTag] = useState(pushImageTag ?? "");
  // A build server needs a registry (the deploy server pulls the image); push is then implied.
  const effectivePush = (push && !!reg) || (!!buildServer && !!reg);
  // The name and alias only mean something while pushing: clearing the registry clears them (the hub does the same).
  useEffect(() => {
    if (!effectivePush) {
      setName("");
      setTag("");
    }
  }, [effectivePush]);
  const tagSource = source === "GIT" ? "GIT" : "IMAGE";
  const nameTrim = name.trim();
  const tagTrim = tag.trim();
  const nameInvalid = effectivePush && nameTrim !== "" && validatePushName(nameTrim) !== null;
  const tagInvalid = effectivePush && tagTrim !== "" && validateTagTemplate(tagTrim, tagSource) !== null;
  const registry = teamRegistries.find((r) => r.id === reg);
  const nameChanged = nameTrim !== (pushImageName ?? "");
  const tagChanged = tagTrim !== (pushImageTag ?? "");
  const [conflict, setConflict] = useState(false);
  const save = useMutation({
    mutationFn: () =>
      api.setAppBuildConfig(id, {
        registryId: reg || null,
        pushToRegistry: effectivePush,
        buildServerId: buildServer || null,
        // Only when changed, so a card that never touched them sends the byte-identical payload of before.
        ...(nameChanged ? { pushImageName: nameTrim || null } : {}),
        ...(tagChanged ? { pushImageTag: tagTrim || null } : {}),
      }),
    onMutate: () => setConflict(false),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) setConflict(true);
      else toast(e instanceof Error ? e.message : t("apps.buildSaveFailed"), "error");
    },
    meta: { successMessage: t("apps.saved") },
  });
  const addToken = (tok: string) => setTag((v) => `${v}${tok}`);

  return (
    <SectionCard title={t("apps.buildConfig")} desc={t("apps.buildConfigDesc")}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <select style={{ ...envField, width: 240 }} value={reg} onChange={(e) => setReg(e.target.value)} aria-label={t("apps.buildRegistry")}>
          <option value="">{t("apps.buildRegistryNone")}</option>
          {teamRegistries.map((r) => (
            <option key={r.id} value={r.id}>{r.name}</option>
          ))}
        </select>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: reg ? "var(--c-tx)" : "var(--c-tx3)" }}>
          <input type="checkbox" checked={effectivePush} disabled={!reg || (!!buildServer && !!reg)} onChange={(e) => setPush(e.target.checked)} />
          {t("apps.pushToRegistry")}
        </label>
        <Btn onClick={() => save.mutate()} disabled={save.isPending || nameInvalid || tagInvalid}>{t("apps.save")}</Btn>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 8 }}>
        <select style={{ ...envField, width: 240 }} value={buildServer} onChange={(e) => setBuildServer(e.target.value)} aria-label={t("apps.buildServer")}>
          <option value="">{t("apps.buildServerNone")}</option>
          {buildServers.map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
        <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t(reg ? "apps.buildServerHint" : "apps.buildServerCarryHint")}</span>
      </div>
      {/* Custom pushed repository + mutable alias tag (next to the always-pushed immutable :<deploymentId> tag). */}
      {source !== "COMPOSE" && (
        <div style={{ marginTop: 14 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input
              style={{ ...envField, flex: "1 1 220px", ...(nameInvalid ? { borderColor: "var(--c-r)" } : {}) }}
              placeholder={`tugra_${id}`}
              value={name}
              disabled={!effectivePush}
              onChange={(e) => { setName(e.target.value); setConflict(false); }}
              aria-label={t("apps.buildConfigImageName")}
              aria-invalid={nameInvalid}
              spellCheck={false}
            />
            <input
              style={{ ...envField, flex: "1 1 200px", ...(tagInvalid ? { borderColor: "var(--c-r)" } : {}) }}
              placeholder={source === "GIT" ? "{branch}" : "latest"}
              value={tag}
              disabled={!effectivePush}
              onChange={(e) => setTag(e.target.value)}
              aria-label={t("apps.buildConfigAliasTag")}
              aria-invalid={tagInvalid}
              spellCheck={false}
            />
            {source === "GIT" && (
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                {["{sha}", "{branch}"].map((tok) => (
                  <Btn key={tok} variant="ghost" disabled={!effectivePush} onClick={() => addToken(tok)}>{t("apps.buildConfigAliasInsert", { token: tok })}</Btn>
                ))}
              </div>
            )}
          </div>
          <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: "6px 0 0" }}>{t("apps.buildConfigImageNameHint")}</p>
          <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: "4px 0 0" }}>{t("apps.buildConfigAliasTagHint")}</p>
          {!effectivePush && <p role="note" style={{ fontSize: 12, color: "var(--c-tx3)", margin: "6px 0 0" }}>{t("apps.buildConfigNeedsPush")}</p>}
          {nameInvalid && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginTop: 6 }}>{t("apps.buildConfigNameInvalid")}</div>}
          {tagInvalid && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginTop: 6 }}>{t("apps.buildConfigAliasInvalid")}</div>}
          {conflict && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginTop: 6 }}>{t("apps.buildConfigRepoTaken")}</div>}
          {effectivePush && registry && !nameInvalid && (
            <div style={{ marginTop: 8, fontSize: 12 }} aria-label={t("apps.buildConfigPreviewLabel")}>
              <div style={{ color: "var(--c-tx3)" }}>{t("apps.buildConfigPreviewImmutable")}</div>
              <code className="mono" style={{ wordBreak: "break-all" }}>{registryRefPreview(registry, id, nameTrim || null, "{deploymentId}")}</code>
              {tagTrim !== "" && !tagInvalid && (
                <>
                  <div style={{ color: "var(--c-tx3)", marginTop: 6 }}>{t("apps.buildConfigPreviewAlias")}</div>
                  <code className="mono" style={{ wordBreak: "break-all" }}>{aliasRefPreview(registry, id, nameTrim || null, tagTrim, { branch: gitBranch ?? "main" })}</code>
                </>
              )}
            </div>
          )}
        </div>
      )}
      {teamRegistries.length === 0 && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8 }}>{t("apps.buildNoRegistries")}</div>}
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.envRedeploy")}</div>}
    </SectionCard>
  );
}

export function ContainerCommandCard({ id, entrypoint, command }: { id: string; entrypoint: string[] | null; command: string[] | null }) {
  const t = useT();
  const qc = useQueryClient();
  const [epText, setEpText] = useState((entrypoint ?? []).join("\n"));
  const [clearEp, setClearEp] = useState(Array.isArray(entrypoint) && entrypoint.length === 0);
  const [cmdText, setCmdText] = useState((command ?? []).join("\n"));
  const parse = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);
  const save = useMutation({
    mutationFn: () => {
      const epArr = parse(epText);
      // Checkbox = reset the image entrypoint with no replacement ([]); otherwise non-empty text, else default.
      const containerEntrypoint = clearEp ? [] : epArr.length ? epArr : null;
      const cmdArr = parse(cmdText);
      return api.setAppContainerCommand(id, { containerEntrypoint, containerCommand: cmdArr.length ? cmdArr : null });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });
  const field: React.CSSProperties = { ...envField, width: "100%", boxSizing: "border-box", minHeight: 52, resize: "vertical", fontFamily: "monospace" };
  return (
    <SectionCard title={t("apps.containerCommand")} desc={t("apps.containerCommandDesc")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 12, color: "var(--c-tx2)" }}>{t("apps.containerEntrypoint")}</span>
          <textarea style={field} placeholder={t("apps.containerCommandPlaceholder")} value={epText} disabled={clearEp} onChange={(e) => setEpText(e.target.value)} />
        </label>
        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 12, color: "var(--c-tx2)" }}>
          <input type="checkbox" checked={clearEp} onChange={(e) => setClearEp(e.target.checked)} />
          {t("apps.containerEntrypointClear")}
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 12, color: "var(--c-tx2)" }}>{t("apps.containerCommandArgs")}</span>
          <textarea style={field} placeholder={t("apps.containerCommandPlaceholder")} value={cmdText} onChange={(e) => setCmdText(e.target.value)} />
        </label>
        <div><Btn onClick={() => save.mutate()} disabled={save.isPending}>{t("apps.save")}</Btn></div>
      </div>
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.containerCommandRedeploy")}</div>}
    </SectionCard>
  );
}

export function RestartPolicyCard({ id, restartPolicy, restartMaxRetries }: { id: string; restartPolicy: string | null; restartMaxRetries: number | null }) {
  const t = useT();
  const qc = useQueryClient();
  const POLICIES = ["unless-stopped", "always", "on-failure", "no"] as const;
  const [policy, setPolicy] = useState<string>(restartPolicy ?? "unless-stopped");
  const [retries, setRetries] = useState(restartMaxRetries == null ? "" : String(restartMaxRetries)); // blank = unlimited
  const onFailure = policy === "on-failure";
  const save = useMutation({
    // "unless-stopped" is the default → store null (keeps the run line byte-identical); else the chosen policy.
    // The retry cap only applies to on-failure (the hub rejects it with any other policy), so it's sent only then.
    mutationFn: () =>
      api.setAppRestartPolicy(id, policy === "unless-stopped" ? null : policy, ...(onFailure ? [retries.trim() === "" ? null : Number(retries)] : [])),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });
  const label: Record<string, string> = {
    "unless-stopped": t("apps.restartPolicy_unlessStopped"),
    always: t("apps.restartPolicy_always"),
    "on-failure": t("apps.restartPolicy_onFailure"),
    no: t("apps.restartPolicy_no"),
  };
  return (
    <SectionCard title={t("apps.restartPolicy")} desc={t("apps.restartPolicyDesc")}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <select
          aria-label={t("apps.restartPolicy")}
          value={policy}
          onChange={(e) => {
            setPolicy(e.target.value);
            if (e.target.value !== "on-failure") setRetries(""); // the cap belongs to on-failure only
          }}
          style={{ ...envField, maxWidth: 240 }}
        >
          {POLICIES.map((p) => (
            <option key={p} value={p}>{label[p]}</option>
          ))}
        </select>
        {onFailure && (
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--c-tx)" }}>
            {t("apps.restartMaxRetries")}
            <input type="number" min={1} max={1000} placeholder="∞" style={{ ...envField, width: 80 }} value={retries} onChange={(e) => setRetries(e.target.value)} aria-label={t("apps.restartMaxRetries")} />
          </label>
        )}
        <Btn onClick={() => save.mutate()} disabled={save.isPending}>{t("apps.save")}</Btn>
      </div>
      {onFailure && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 8 }}>{t("apps.restartMaxRetriesHint")}</div>}
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.restartPolicyRedeploy")}</div>}
    </SectionCard>
  );
}

export function ContainerPortCard({ id, containerPort, hostPort = null, hostPortBind = "public", clustered = false }: { id: string; containerPort: number | null; /** The domainless app's published host port (null = none). */ hostPort?: number | null; hostPortBind?: "public" | "loopback"; clustered?: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const bind = useMutation({
    mutationFn: (loopback: boolean) => api.setAppHostPortBind(id, loopback ? "loopback" : "public"),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });
  const [val, setVal] = useState<string>(String(containerPort ?? 80));
  useEffect(() => setVal(String(containerPort ?? 80)), [containerPort]);
  const n = Number(val);
  const valid = /^\d+$/.test(val.trim()) && Number.isInteger(n) && n >= 1 && n <= 65535;
  const save = useMutation({
    mutationFn: () => api.setAppContainerPort(id, n),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });
  return (
    <SectionCard title={t("apps.containerPort")} desc={t("apps.containerPortCardDesc")}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <input
          aria-label={t("apps.containerPort")}
          inputMode="numeric"
          value={val}
          onChange={(e) => setVal(e.target.value)}
          placeholder="80"
          style={{ ...envField, maxWidth: 160 }}
        />
        <Btn onClick={() => save.mutate()} disabled={save.isPending || !valid}>{t("apps.save")}</Btn>
      </div>
      {!valid && val.trim() !== "" && <div style={{ fontSize: 12, color: "var(--c-r)", marginTop: 8 }}>{t("apps.containerPortInvalid")}</div>}
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.containerPortRedeploy")}</div>}
      {hostPort != null && (
        <div style={{ marginTop: 12 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--c-tx2)" }}>
            <input
              type="checkbox"
              checked={hostPortBind === "loopback"}
              disabled={bind.isPending || (clustered && hostPortBind !== "loopback")}
              onChange={(e) => bind.mutate(e.target.checked)}
            />
            {t("apps.hostPortLoopback", { port: hostPort })}
          </label>
          <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: "4px 0 0" }}>
            {t(hostPortBind === "loopback" ? "apps.hostPortLoopbackOnDesc" : clustered ? "apps.hostPortLoopbackCluster" : "apps.hostPortPublicWarning")}
          </p>
        </div>
      )}
    </SectionCard>
  );
}

export function DeployHooksCard({ id, pre, post, source = "IMAGE", composeHookService = null, composeServices = [] }: { id: string; pre: string | null; post: string | null; source?: AppSource; composeHookService?: string | null; composeServices?: string[] }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const isCompose = source === "COMPOSE";
  const [preVal, setPreVal] = useState(pre ?? "");
  const [postVal, setPostVal] = useState(post ?? "");
  const [service, setService] = useState(composeHookService ?? "");
  // Git-compose: the service names are unknown until the stack is rendered, so they are detected on demand.
  const [detected, setDetected] = useState<string[]>([]);
  const names = composeServices.length ? composeServices : detected;
  const detect = useMutation({
    mutationFn: () => api.previewAppCompose(id),
    onSuccess: (r) => setDetected(r.services),
    onError: (e) => toast(e instanceof Error ? e.message : t("apps.deployHooksDetectFailed"), "error"),
  });
  const hooked = preVal.trim() !== "" || postVal.trim() !== "";
  const needsService = isCompose && hooked && service.trim() === "";
  const save = useMutation({
    mutationFn: () =>
      api.setAppDeployHooks(id, {
        preDeployCommand: preVal.trim() || null,
        postDeployCommand: postVal.trim() || null,
        ...(isCompose ? { composeHookService: hooked ? service.trim() : null } : {}),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["app", id] }),
    meta: { successMessage: t("apps.saved") },
  });
  const field: React.CSSProperties = { ...envField, width: "100%", boxSizing: "border-box", minHeight: 52, resize: "vertical" };
  return (
    <SectionCard title={t("apps.deployHooks")} desc={t(isCompose ? "apps.deployHooksComposeDesc" : "apps.deployHooksDesc")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {isCompose && (
          <div>
            <span style={{ fontSize: 12, color: "var(--c-tx2)" }}>{t("apps.deployHooksService")}</span>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 4 }}>
              {names.length > 0 ? (
                <select style={{ ...envField, width: 240 }} value={service} onChange={(e) => setService(e.target.value)} aria-label={t("apps.deployHooksService")}>
                  <option value="">{t("apps.deployHooksServiceSelect")}</option>
                  {/* a stored service that the current file no longer lists stays visible so it can be fixed */}
                  {service && !names.includes(service) && <option value={service}>{service}</option>}
                  {names.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              ) : (
                <input style={{ ...envField, width: 240 }} placeholder={t("apps.deployHooksServicePlaceholder")} value={service} onChange={(e) => setService(e.target.value)} aria-label={t("apps.deployHooksService")} spellCheck={false} />
              )}
              {composeServices.length === 0 && (
                <Btn variant="ghost" onClick={() => detect.mutate()} disabled={detect.isPending}>{t(detect.isPending ? "apps.deployHooksDetecting" : "apps.deployHooksDetect")}</Btn>
              )}
            </div>
            <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: "4px 0 0" }}>{t("apps.deployHooksServiceHint")}</p>
            {needsService && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginTop: 4 }}>{t("apps.deployHooksServiceRequired")}</div>}
          </div>
        )}
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 12, color: "var(--c-tx2)" }}>{t("apps.preDeployCommand")}</span>
          <textarea style={field} placeholder={t("apps.preDeployPlaceholder")} value={preVal} onChange={(e) => setPreVal(e.target.value)} />
          {isCompose && <span style={{ fontSize: 11, color: "var(--c-tx3)" }}>{t("apps.deployHooksPreComposeHint")}</span>}
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 12, color: "var(--c-tx2)" }}>{t("apps.postDeployCommand")}</span>
          <textarea style={field} placeholder={t("apps.postDeployPlaceholder")} value={postVal} onChange={(e) => setPostVal(e.target.value)} />
          {isCompose && <span style={{ fontSize: 11, color: "var(--c-tx3)" }}>{t("apps.deployHooksPostComposeHint")}</span>}
        </label>
        <div><Btn onClick={() => save.mutate()} disabled={save.isPending || needsService}>{t("apps.save")}</Btn></div>
      </div>
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.deployHooksRedeploy")}</div>}
    </SectionCard>
  );
}

export function CredentialsCard({
  id,
  source,
  gitUrl,
  composePath,
  hasGitToken,
  hasGitSshKey,
  gitSshPublicKey,
  registryUrl,
  registryUser,
}: {
  id: string;
  source: string;
  gitUrl: string | null;
  composePath: string | null;
  hasGitToken: boolean;
  hasGitSshKey: boolean;
  gitSshPublicKey: string | null;
  registryUrl: string | null;
  registryUser: string | null;
}) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  // A GIT build OR a git-sourced COMPOSE app both clone a repo → both manage a deploy key / git token here.
  const isGit = source === "GIT" || (source === "COMPOSE" && composePath != null);
  // An ssh:// / git@ repo authenticates with a deploy key, not a token.
  const sshRepo = isGit && !!gitUrl && /^(ssh:\/\/|[\w.-]+@[\w.-]+:)/.test(gitUrl);
  const [gitToken, setGitToken] = useState("");
  const [url, setUrl] = useState(registryUrl ?? "");
  const [user, setUser] = useState(registryUser ?? "");
  const [token, setToken] = useState("");
  const invalidate = () => qc.invalidateQueries({ queryKey: ["app", id] });
  const save = useMutation({
    mutationFn: () =>
      api.setAppCredentials(
        id,
        isGit
          ? { gitToken: gitToken.trim() || null }
          : { registry: user.trim() && token.trim() ? { url: url.trim() || undefined, user: user.trim(), token } : null },
      ),
    onSuccess: () => { setGitToken(""); setToken(""); invalidate(); },
  });
  const genKey = useMutation({
    mutationFn: () => api.generateGitSshKey(id),
    onSuccess: () => { invalidate(); toast(t("apps.deployKeyGenerated"), "success"); },
  });
  const rmKey = useMutation({
    mutationFn: () => api.removeGitSshKey(id),
    onSuccess: () => { invalidate(); toast(t("apps.deployKeyRemoved"), "success"); },
  });
  // Regenerating invalidates the key already added to the repository, and removing drops it: both break
  // the next clone until the operator acts, so they are confirmed.
  const regenKey = async () => {
    if (genKey.isPending) return;
    if (await confirm({ body: t("apps.deployKeyRegenConfirm"), danger: true })) genKey.mutate();
  };
  const removeKey = async () => {
    if (rmKey.isPending) return;
    if (await confirm({ body: t("apps.deployKeyRemoveConfirm"), danger: true })) rmKey.mutate();
  };

  return (
    <SectionCard title={t("apps.credentials")} desc={t("apps.credentialsDesc")}>
      {sshRepo ? (
        gitSshPublicKey ? (
          <div>
            <p style={{ fontSize: 12, color: "var(--c-tx2)", margin: "0 0 6px" }}>{t("apps.deployKeyHint")}</p>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input readOnly value={gitSshPublicKey} onFocus={(e) => e.currentTarget.select()} aria-label={t("apps.deployKey")} style={{ ...envField, flex: 1, minWidth: 200, fontFamily: "monospace", fontSize: 11 }} />
              <CopyBtn text={gitSshPublicKey} label={t("apps.copy")} />
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <Btn variant="ghost" onClick={() => void regenKey()} loading={genKey.isPending}>{t("apps.deployKeyRegen")}</Btn>
              <Btn variant="dangerGhost" onClick={() => void removeKey()} loading={rmKey.isPending}>{t("apps.deployKeyRemove")}</Btn>
            </div>
          </div>
        ) : (
          <div>
            <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 8px" }}>{t("apps.deployKeyNone")}</p>
            <Btn onClick={() => genKey.mutate()} loading={genKey.isPending}>{t("apps.deployKeyGenerate")}</Btn>
            {genKey.isError && <div style={{ fontSize: 12, color: "var(--c-r)", marginTop: 8 }}>{(genKey.error as Error).message}</div>}
          </div>
        )
      ) : isGit ? (
        <div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input
              style={{ ...envField, flex: 1, minWidth: 200 }}
              type="password"
              placeholder={hasGitToken ? t("apps.gitTokenSet") : t("apps.gitToken")}
              value={gitToken}
              onChange={(e) => setGitToken(e.target.value)}
              aria-label={t("apps.gitToken")}
            />
            <Btn onClick={() => save.mutate()} disabled={save.isPending}>{t("apps.save")}</Btn>
          </div>
          <p style={{ fontSize: 11, color: "var(--c-tx3)", margin: "6px 0 0" }}>{t("apps.gitTokenHint")}</p>
        </div>
      ) : (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <input style={{ ...envField, width: 200 }} placeholder={t("apps.registryUrl")} value={url} onChange={(e) => setUrl(e.target.value)} aria-label={t("apps.registryUrl")} />
          <input style={{ ...envField, width: 150 }} placeholder={t("apps.registryUser")} value={user} onChange={(e) => setUser(e.target.value)} aria-label={t("apps.registryUser")} />
          <input style={{ ...envField, flex: 1, minWidth: 160 }} type="password" placeholder={t("apps.registryToken")} value={token} onChange={(e) => setToken(e.target.value)} aria-label={t("apps.registryToken")} />
          <Btn onClick={() => save.mutate()} disabled={save.isPending}>{t("apps.save")}</Btn>
        </div>
      )}
      {save.isSuccess && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 8 }}>{t("apps.envRedeploy")}</div>}
    </SectionCard>
  );
}

/** Heuristic for a build-arg key that is probably a credential (the value would be baked into the image). */
export function looksSensitiveKey(key: string): boolean {
  // Token-boundary match: NPM_TOKEN / DB_PASSWORD / API_KEY / AWS_SECRET_ACCESS_KEY / NEXTAUTH_SECRET flag;
  // NEXTAUTH_URL / AUTHOR / PRIVATE_REGISTRY_URL / KEYCLOAK_URL do not.
  return /(^|[_-])(secret|token|passw(or)?d|private[_-]?key|api[_-]?key|access[_-]?key|credential|auth[_-]?(key|token|secret))s?($|[_-])/i.test(key);
}

/** Valid BuildKit secret id (mirrors the hub's BUILD_SECRET_KEY). */
export const BUILD_SECRET_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Build-time SECRETS: BuildKit `--secret` mounts for Dockerfile builds. Unlike build args they never reach an
 * image layer / `docker history` / a pushed image. Values are shown masked once saved (the API returns them to
 * writers, but the card never prints a stored value back into a text field unless the user reveals it).
 */
export function BuildSecretsCard({ id, buildType, source }: { id: string; buildType: BuildType; source: AppSource }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const eligible = source === "GIT" && buildType === "DOCKERFILE";
  const { data: secrets, isSuccess, isError } = useQuery({ queryKey: ["appBuildSecrets", id], queryFn: () => api.getAppBuildSecrets(id), enabled: eligible });
  const [rows, setRows] = useState<{ key: string; value: string; stored: boolean; reveal: boolean }[]>([]);
  useEffect(() => {
    if (secrets) setRows(Object.entries(secrets).map(([key, value]) => ({ key, value, stored: true, reveal: false })));
  }, [secrets]);
  const save = useMutation({
    mutationFn: () => {
      const map: Record<string, string> = {};
      for (const r of rows) if (r.key.trim()) map[r.key.trim()] = r.value;
      return api.setAppBuildSecrets(id, map);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["appBuildSecrets", id] });
      toast(t("apps.buildSecretsRedeploy"), "success");
    },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("apps.actionFailed"), "error"),
  });
  const setRow = (i: number, patch: Partial<{ key: string; value: string; reveal: boolean }>) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch, stored: patch.value !== undefined ? false : r.stored } : r)));
  const dups = duplicateKeys(rows);
  const dupSet = new Set(dups);
  const badKeys = rows.map((r) => r.key.trim()).filter((k) => k && !BUILD_SECRET_KEY.test(k));
  const example = rows.find((r) => r.key.trim())?.key.trim() || "NPM_TOKEN";
  // Saving before the stored map has loaded would replace it with an empty one — never offer Save until then.
  const canSave = isSuccess && !save.isPending && dups.length === 0 && badKeys.length === 0;

  return (
    <SectionCard title={t("apps.buildSecrets")} desc={t("apps.buildSecretsDesc")}>
      {!eligible ? (
        <div role="status" style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("apps.buildSecretsNotDockerfile")}</div>
      ) : (
        <>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {rows.map((r, i) => {
              const isDup = !!r.key.trim() && dupSet.has(r.key.trim());
              const masked = r.stored && !r.reveal;
              return (
                <div key={i} style={{ display: "flex", gap: 6 }}>
                  <input style={{ ...envField, width: 200, ...(isDup ? { borderColor: "var(--c-r)" } : {}) }} placeholder={t("apps.envKey")} value={r.key} onChange={(e) => setRow(i, { key: e.target.value })} aria-invalid={isDup} aria-label={t("apps.envKey")} />
                  <input
                    style={{ ...envField, flex: 1 }}
                    type="text"
                    placeholder={masked ? t("apps.buildSecretsValueHidden") : t("apps.envValue")}
                    value={masked ? "" : r.value}
                    readOnly={masked}
                    onChange={(e) => setRow(i, { value: e.target.value })}
                    aria-label={t("apps.envValue")}
                  />
                  {r.stored && (
                    <button
                      type="button"
                      aria-label={r.reveal ? t("apps.buildSecretsHide") : t("apps.buildSecretsReveal")}
                      aria-pressed={r.reveal}
                      onClick={() => setRow(i, { reveal: !r.reveal })}
                      style={{ ...envField, cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                    >
                      {r.reveal ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  )}
                  <button aria-label={t("common.remove")} onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))} style={{ ...envField, cursor: "pointer", color: "var(--c-r)", display: "inline-flex", alignItems: "center", justifyContent: "center" }}><X size={14} /></button>
                </div>
              );
            })}
          </div>
          {isError && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginTop: 8 }}>{t("apps.buildSecretsLoadFailed")}</div>}
          {dups.length > 0 && <div style={{ fontSize: 12, color: "var(--c-r)", marginTop: 8 }}>{t("apps.envDupWarning", { keys: dups.join(", ") })}</div>}
          {badKeys.length > 0 && <div style={{ fontSize: 12, color: "var(--c-r)", marginTop: 8 }}>{t("apps.buildSecretsInvalidKey", { keys: badKeys.join(", ") })}</div>}
          <p className="mono" style={{ fontSize: 11, color: "var(--c-tx3)", margin: "10px 0 0" }}>{t("apps.buildSecretsHow", { key: example })}</p>
          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
            <Btn variant="ghost" onClick={() => setRows((rs) => [...rs, { key: "", value: "", stored: false, reveal: true }])} disabled={!isSuccess}>{t("apps.buildSecretsAdd")}</Btn>
            <div style={{ flex: 1 }} />
            <Btn onClick={() => save.mutate()} disabled={!canSave}>{t("apps.save")}</Btn>
          </div>
        </>
      )}
    </SectionCard>
  );
}
