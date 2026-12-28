"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useT } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import { byReason, chosenRefs, firstChoice, DOKKU_COMMAND, DOKKU_VALUES_COMMAND, MAX_ALL_CHARS, MAX_FILE_CHARS, type PlatformFileApp, type PlatformFileInput, type PlatformFilePreview, type PlatformFileResult } from "../lib/platform-file";
import { defaultEnvId } from "../lib/resource-new";
import { scopeByTeam } from "../lib/team-scope";
import { CopyBtn } from "./copy-row";
import { Checkbox, Field, Select, Textarea, TextInput } from "./form";
import { FollowedRun, useFollowedRun, type FollowedRunState } from "./followed-run";
import { ProjectPicker } from "./project-picker";
import { Badge, Btn, Card, EmptyState, SectionCard, Spinner } from "./ui";

const text: React.CSSProperties = { margin: 0, fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)" };
const small: React.CSSProperties = { ...text, fontSize: 12, overflowWrap: "anywhere" };
const list: React.CSSProperties = { listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 14 };
const code: React.CSSProperties = { margin: 0, padding: "10px 12px", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", fontSize: 12, lineHeight: 1.5, overflowX: "auto" };
const grid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12, alignItems: "start" };

/** The hub names a code for everything it can say about a file; anything else is its own sentence. */
function useErrorText() {
  const t = useT();
  return (e: unknown): string => {
    const code = e instanceof ApiError ? e.code : undefined;
    const data = e instanceof ApiError ? e.data : undefined;
    const known = ["file_broken", "file_too_large", "file_unknown", "mixed_platforms", "nothing_found", "repository_needed", "nothing_chosen"];
    if (!code || !known.includes(code)) return e instanceof Error ? e.message : String(e);
    const key = code === "file_broken" && !data?.line ? "file_broken_plain" : code;
    return t(`platformFile.error.${key}`, { file: String(data?.file ?? ""), line: String(data?.line ?? "") });
  };
}

/** Choose the files, look at what they make, create it. */
export function PlatformFileImport() {
  const [input, setInput] = useState<PlatformFileInput | null>(null);
  const [preview, setPreview] = useState<PlatformFilePreview | null>(null);
  const [result, setResult] = useState<PlatformFileResult | null>(null);
  const [round, setRound] = useState(0);
  const t = useT();
  const run = useFollowedRun("import.platform_file");
  if (result) {
    return (
      <Done
        result={result}
        onAgain={() => {
          setResult(null);
          setPreview(null);
          setInput(null);
          setRound((n) => n + 1);
        }}
      />
    );
  }
  return (
    <>
      {/* kept while the preview is shown: going back finds everything as it was */}
      {!preview && <FollowedRun run={run} title={t("progressRun.importRunning")} pending={false} />}
      <div hidden={!!preview}>
        <Choose
          key={round}
          onChecked={(i, p) => {
            setInput(i);
            setPreview(p);
          }}
        />
      </div>
      {preview && input && <Review input={input} preview={preview} run={run} onBack={() => setPreview(null)} onDone={setResult} />}
    </>
  );
}

function Choose({ onChecked }: { onChecked: (input: PlatformFileInput, preview: PlatformFilePreview) => void }) {
  const t = useT();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const servers = useQuery({ queryKey: ["servers"], queryFn: () => api.listServers() });
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: () => api.listProjects() });
  const { data: gitSources = [] } = useQuery({ queryKey: ["gitSources"], queryFn: () => api.listGitSources() });
  const [files, setFiles] = useState<{ name: string; text: string }[]>([]);
  const [tooLarge, setTooLarge] = useState(false);
  const [variables, setVariables] = useState("");
  const [serverId, setServerId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [envId, setEnvId] = useState("");
  const [repository, setRepository] = useState("");
  const [branch, setBranch] = useState("");
  const [gitSourceId, setGitSourceId] = useState("");

  const all = servers.data ?? [];
  const server = all.find((s) => s.id === serverId) ?? (all.length === 1 ? all[0] : undefined);
  const pool = server ? scopeByTeam(projects, server.teamId) : [];
  const project = pool.find((p) => p.id === projectId);
  const sources = server ? gitSources.filter((s) => s.teamId === server.teamId) : [];
  useEffect(() => {
    if (!project && pool.length === 1) setProjectId(pool[0].id);
    else if (project && !project.environments.some((e) => e.id === envId)) setEnvId(defaultEnvId(project));
  }, [project, pool, envId]);

  const pick = async (chosen: FileList | null) => {
    const picked = [...(chosen ?? [])];
    const large = picked.some((f) => f.size > MAX_FILE_CHARS) || picked.reduce((sum, f) => sum + f.size, 0) > MAX_ALL_CHARS;
    setTooLarge(large);
    setFiles(large ? [] : await Promise.all(picked.map(async (f) => ({ name: f.name, text: await f.text() }))));
  };
  const input: PlatformFileInput | null =
    server && envId && project && (files.length > 0 || variables.trim())
      ? {
          serverId: server.id,
          environmentId: envId,
          files: [...files, ...(variables.trim() ? [{ name: ".env", text: variables }] : [])],
          ...(repository.trim() ? { repository: repository.trim() } : {}),
          ...(branch.trim() ? { branch: branch.trim() } : {}),
          ...(gitSourceId && sources.some((s) => s.id === gitSourceId) ? { gitSourceId } : {}),
        }
      : null;
  const check = useMutation({ mutationFn: (i: PlatformFileInput) => api.previewPlatformFile(i), onSuccess: (p, i) => onChecked(i, p) });

  if (servers.isLoading) return <Spinner />;
  if (!all.length) return <Card style={{ padding: 16 }}><EmptyState>{t("platformFile.noServers")}</EmptyState></Card>;
  return (
    <Card style={{ padding: 16 }}>
      <form onSubmit={(e) => { e.preventDefault(); if (input) check.mutate(input); }} style={{ display: "grid", gap: 16 }}>
        <Field label={t("platformFile.files")} htmlFor="pf-files" hint={t("platformFile.filesHint")}>
          <input id="pf-files" type="file" multiple onChange={(e) => void pick(e.target.files)} style={{ minHeight: 44, fontSize: 13, maxWidth: "100%" }} />
        </Field>
        <FromDokku />
        {tooLarge && <span role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{t("platformFile.tooLarge")}</span>}
        <Field label={t("platformFile.variables")} htmlFor="pf-env" hint={t("platformFile.variablesHint")}>
          <Textarea id="pf-env" rows={4} value={variables} onChange={(e) => setVariables(e.target.value)} autoComplete="off" spellCheck={false} />
        </Field>
        <div style={grid}>
          <Field label={t("platformFile.server")} htmlFor="pf-server">
            <Select id="pf-server" value={server?.id ?? ""} onChange={(v) => { setServerId(v); setProjectId(""); setEnvId(""); }} required placeholder={t("common.select")} options={all.map((s) => ({ value: s.id, label: s.name }))} />
          </Field>
          <Field label={t("platformFile.project")} htmlFor="pf-project">
            <ProjectPicker
              id="pf-project"
              value={project?.name ?? ""}
              projects={pool.map((p) => ({ name: p.name }))}
              disabled={!server}
              onChange={(name) => setProjectId(pool.find((p) => p.name.toLowerCase() === name.toLowerCase())?.id ?? "")}
              onCreate={async (name) => {
                if (!server) return;
                const made = await api.createProject(server.teamId, name);
                await qc.refetchQueries({ queryKey: ["projects"] });
                setProjectId(made.id);
              }}
            />
          </Field>
          {project && project.environments.length > 1 && (
            <Field label={t("platformFile.environment")} htmlFor="pf-environment">
              <Select id="pf-environment" value={envId} onChange={setEnvId} options={project.environments.map((e) => ({ value: e.id, label: e.name }))} />
            </Field>
          )}
        </div>
        <div style={grid}>
          <Field label={t("platformFile.repository")} htmlFor="pf-repo" hint={t("platformFile.repositoryHint")}>
            <TextInput id="pf-repo" value={repository} onChange={(e) => setRepository(e.target.value)} placeholder="https://github.com/owner/repository" inputMode="url" autoCapitalize="none" />
          </Field>
          <Field label={t("platformFile.branch")} htmlFor="pf-branch">
            <TextInput id="pf-branch" value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" autoCapitalize="none" />
          </Field>
          {sources.length > 0 && (
            <Field label={t("platformFile.source")} htmlFor="pf-source">
              <Select id="pf-source" value={gitSourceId} onChange={setGitSourceId} options={[{ value: "", label: t("platformFile.sourceNone") }, ...sources.map((s) => ({ value: s.id, label: s.name }))]} />
            </Field>
          )}
        </div>
        <div><Btn type="submit" className="phone-wide" loading={check.isPending} disabled={!input}>{t("platformFile.check")}</Btn></div>
        {check.isError && <span role="alert" style={{ fontSize: 13, color: "var(--c-r)" }}>{errorText(check.error)}</span>}
      </form>
    </Card>
  );
}

/** Dokku keeps its settings on the server: the command that writes them to a file. */
function FromDokku() {
  const t = useT();
  return (
    <details>
      <summary style={{ cursor: "pointer", fontSize: 13, minHeight: 44, display: "flex", alignItems: "center" }}>{t("platformFile.dokku.title")}</summary>
      <div style={{ display: "grid", gap: 10, minWidth: 0 }}>
        <p style={text}>{t("platformFile.dokku.hint")}</p>
        <pre className="mono" tabIndex={0} style={code}>{DOKKU_COMMAND}</pre>
        <div><CopyBtn text={DOKKU_COMMAND} label={t("platformFile.dokku.copy")} className="phone-wide" /></div>
        <p style={text}>{t("platformFile.dokku.values")}</p>
        <pre className="mono" tabIndex={0} style={code}>{DOKKU_VALUES_COMMAND}</pre>
        <p style={{ ...text, color: "var(--c-am)" }}>{t("platformFile.dokku.built")}</p>
      </div>
    </details>
  );
}

function Review({ input, preview, run, onBack, onDone }: { input: PlatformFileInput; preview: PlatformFilePreview; run: FollowedRunState; onBack: () => void; onDone: (r: PlatformFileResult) => void }) {
  const t = useT();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const [picked, setPicked] = useState(() => firstChoice(preview));
  const [repositories, setRepositories] = useState<Record<string, RepositoryText>>({});
  const apply = useMutation({
    mutationFn: () => api.applyPlatformFile({ ...input, ...chosenRefs(preview, picked), ...repositoriesOf(repositories, picked) }, run.begin()),
    onSuccess: (r) => {
      run.forget();
      for (const queryKey of [["apps"], ["databases"], ["projects"]]) void qc.invalidateQueries({ queryKey });
      onDone(r);
    },
    onError: run.refused,
  });
  const flip = (ref: string) =>
    setPicked((had) => {
      const next = new Set(had);
      if (!next.delete(ref)) next.add(ref);
      return next;
    });
  const homeless = preview.apps.filter((a) => picked.has(a.ref) && a.needsRepository && !repositories[a.ref]?.url.trim()).map((a) => a.name);
  const empty = !preview.apps.length && !preview.databases.length;
  return (
    <div style={{ display: "grid", gap: 16 }}>
      <SectionCard title={t("platformFile.review")} desc={t("platformFile.reviewHint")}>
        {empty && <p style={text}>{t("platformFile.nothing")}</p>}
        {preview.databases.length > 0 && (
          <>
            <h3 style={{ fontSize: 13, margin: "0 0 8px" }}>{t("platformFile.databases")}</h3>
            <ul style={{ ...list, marginBottom: 20 }}>
              {preview.databases.map((d) => (
                <li key={d.ref}>
                  <Choice name={d.name} note={[d.engine, d.version].filter(Boolean).join(" ")} checked={picked.has(d.ref)} blocked={d.exists ? t("platformFile.exists") : null} onChange={() => flip(d.ref)} />
                </li>
              ))}
            </ul>
          </>
        )}
        {preview.apps.length > 0 && (
          <>
            <h3 style={{ fontSize: 13, margin: "0 0 8px" }}>{t("platformFile.apps")}</h3>
            <ul style={list}>
              {preview.apps.map((a, i) => (
                <li key={a.ref} style={{ display: "grid", gap: 6 }}>
                  <Choice
                    name={a.name}
                    note={[t(`platformFile.roles.${a.role}`), a.role === "web" && a.port ? t("platformFile.port", { port: a.port }) : null].filter(Boolean).join(" · ")}
                    checked={picked.has(a.ref)}
                    blocked={a.exists ? t("platformFile.exists") : a.usable ? null : t("platformFile.unusable")}
                    onChange={() => flip(a.ref)}
                  />
                  {a.needsRepository && picked.has(a.ref) && (
                    <RepositoryFields name={a.name} id={`pf-repo-${i}`} value={repositories[a.ref] ?? NO_REPOSITORY} onChange={(v) => setRepositories((had) => ({ ...had, [a.ref]: v }))} />
                  )}
                  <AppDetails app={a} />
                </li>
              ))}
            </ul>
          </>
        )}
      </SectionCard>
      <Notes preview={preview} />
      {homeless.length > 0 && <p role="alert" style={{ ...text, color: "var(--c-am)" }}>{t("platformFile.needsRepository", { names: homeless.join(", ") })}</p>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {!empty && (
          <Btn className="phone-wide" loading={apply.isPending} disabled={!picked.size || homeless.length > 0} onClick={() => apply.mutate()}>
            {apply.isPending ? t("platformFile.creating") : t("platformFile.create", { count: picked.size })}
          </Btn>
        )}
        <Btn className="phone-wide" variant="ghost" disabled={apply.isPending} onClick={onBack}>{t("platformFile.back")}</Btn>
      </div>
      <FollowedRun run={run} title={t("progressRun.importRunning")} pending={apply.isPending} />
      {apply.isError && <span role="alert" style={{ fontSize: 13, color: "var(--c-r)" }}>{errorText(apply.error)}</span>}
    </div>
  );
}

type RepositoryText = { url: string; branch: string };
const NO_REPOSITORY: RepositoryText = { url: "", branch: "" };

/** What was typed for the chosen apps, as the hub takes it. */
function repositoriesOf(typed: Record<string, RepositoryText>, picked: ReadonlySet<string>): Pick<PlatformFileInput, "repositories"> {
  const rows = Object.entries(typed).filter(([ref, v]) => picked.has(ref) && v.url.trim());
  return rows.length ? { repositories: Object.fromEntries(rows.map(([ref, v]) => [ref, { url: v.url.trim(), ...(v.branch.trim() ? { branch: v.branch.trim() } : {}) }])) } : {};
}

function RepositoryFields({ name, id, value, onChange }: { name: string; id: string; value: RepositoryText; onChange: (v: RepositoryText) => void }) {
  const t = useT();
  return (
    <div style={{ ...grid, paddingLeft: 26 }}>
      <Field label={t("platformFile.repositoryOf", { name })} htmlFor={id}>
        <TextInput id={id} value={value.url} onChange={(e) => onChange({ ...value, url: e.target.value })} placeholder="https://github.com/owner/repository" inputMode="url" autoCapitalize="none" />
      </Field>
      <Field label={t("platformFile.branchOf", { name })} htmlFor={`${id}-branch`}>
        <TextInput id={`${id}-branch`} value={value.branch} onChange={(e) => onChange({ ...value, branch: e.target.value })} placeholder="main" autoCapitalize="none" />
      </Field>
    </div>
  );
}

function Choice({ name, note, checked, blocked, onChange }: { name: string; note: string; checked: boolean; blocked: string | null; onChange: () => void }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 10px", alignItems: "center" }}>
      {blocked ? <strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>{name}</strong> : <Checkbox checked={checked} onChange={onChange} label={<strong style={{ overflowWrap: "anywhere" }}>{name}</strong>} />}
      <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{note}</span>
      {blocked && <Badge tone="muted">{blocked}</Badge>}
    </div>
  );
}

function AppDetails({ app: a }: { app: PlatformFileApp }) {
  const t = useT();
  const rows: [string, string[]][] = [
    ["platformFile.set", a.variables],
    ["platformFile.generated", a.generated],
    ["platformFile.fromDatabase", a.databases.map((d) => d.key)],
    ["platformFile.volumes", a.volumes],
    ["platformFile.tasks", a.tasks.map((x) => `${x.name} (${x.schedule})`)],
    ["platformFile.domains", a.domains],
  ];
  return (
    <div style={{ display: "grid", gap: 4, paddingLeft: 26 }}>
      {(a.image ?? a.repository) && <p className="mono" style={small}>{a.image ?? `${a.repository}${a.branch ? ` (${a.branch})` : ""}`}</p>}
      {a.missing.length > 0 && <MissingList missing={a.missing} />}
      {rows.filter(([, names]) => names.length).map(([key, names]) => (
        <p key={key} style={small}><strong>{t(key)}:</strong> {names.join(", ")}</p>
      ))}
    </div>
  );
}

function MissingList({ missing }: { missing: { key: string; reason: string }[] }) {
  const t = useT();
  return (
    <div>
      <p style={{ ...small, color: "var(--c-am)", fontWeight: 600 }}>{t("platformFile.missingTitle")}</p>
      <ul style={{ margin: 0, paddingLeft: 18 }}>
        {byReason(missing).map(([reason, keys]) => (
          <li key={reason} style={small}><span className="mono">{keys.join(", ")}</span>: {t(`platformFile.missing.${reason}`)}</li>
        ))}
      </ul>
    </div>
  );
}

function Notes({ preview }: { preview: PlatformFilePreview }) {
  const t = useT();
  const rows = (level: "warn" | "info") => (
    <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
      {preview.notes.filter((n) => n.level === level).map((n) => (
        <li key={`${n.field} ${n.code}`} style={small}><span className="mono">{n.field}</span>: {t(`platformFile.note.${n.code}`)}</li>
      ))}
    </ul>
  );
  const has = (level: string) => preview.notes.some((n) => n.level === level);
  return (
    <>
      {has("warn") && <SectionCard title={t("platformFile.notes")}>{rows("warn")}</SectionCard>}
      {has("info") && (
        <details>
          <summary style={{ cursor: "pointer", fontSize: 13, minHeight: 44, display: "flex", alignItems: "center" }}>{t("platformFile.notesInfo")}</summary>
          {rows("info")}
        </details>
      )}
    </>
  );
}

function Done({ result, onAgain }: { result: PlatformFileResult; onAgain: () => void }) {
  const t = useT();
  const items = [...result.databases.map((d) => ({ ...d, path: "databases", missing: [], problems: [] })), ...result.apps.map((a) => ({ ...a, path: "apps" }))];
  return (
    <SectionCard title={t("platformFile.done")} desc={t("platformFile.doneHint")}>
      <ul style={{ ...list, marginBottom: 16 }}>
        {items.map((x) => (
          <li key={`${x.path} ${x.ref}`} style={{ display: "grid", gap: 4 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", minHeight: 44 }}>
              {x.id ? <Link className="tg-link" href={`/${x.path}/${x.id}`} style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{x.name}</Link> : <strong style={{ overflowWrap: "anywhere" }}>{x.name}</strong>}
              <Badge tone={x.status === "failed" ? "warn" : "muted"}>{t(`platformFile.status.${x.status}`)}</Badge>
            </div>
            {x.error && <p style={{ ...small, color: "var(--c-r)" }}>{x.error}</p>}
            {x.missing.length > 0 && <MissingList missing={x.missing} />}
            {x.problems.length > 0 && (
              <div>
                <p style={{ ...small, fontWeight: 600 }}>{t("platformFile.problems")}</p>
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {x.problems.map((p) => <li key={p.field} style={small}><span className="mono">{p.field}</span>: {p.error}</li>)}
                </ul>
              </div>
            )}
          </li>
        ))}
      </ul>
      <Btn className="phone-wide" variant="ghost" onClick={onAgain}>{t("platformFile.again")}</Btn>
    </SectionCard>
  );
}
