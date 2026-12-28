"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useT } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import { MAX_PROJECT_FILE_BYTES, needsByKind, needsServer, split, type ProjectFileInput, type ProjectFileItem, type ProjectFilePlan, type ProjectFileResult } from "../lib/project-file";
import { useConfirm } from "./confirm";
import { FollowedRun, useFollowedRun, type FollowedRunState } from "./followed-run";
import { Checkbox, Field, Select } from "./form";
import { Badge, Btn, Card, SectionCard } from "./ui";

const text: React.CSSProperties = { margin: 0, fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)" };
const small: React.CSSProperties = { ...text, fontSize: 12, overflowWrap: "anywhere" };
const list: React.CSSProperties = { listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 18 };
const value: React.CSSProperties = { margin: 0, fontSize: 12, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 180, overflowY: "auto" };
const alert: React.CSSProperties = { ...text, color: "var(--c-r)" };

const ERRORS = ["file_too_large", "file_broken", "file_unknown", "file_version", "name_missing", "changed_since_plan", "already_applying", "server_not_found", "not_deletable"];
/** The hub names a code for everything it can say about a file; anything else is its own sentence. */
function useErrorText() {
  const t = useT();
  return (e: unknown): string => {
    const code = e instanceof ApiError ? e.code : undefined;
    if (!code || !ERRORS.includes(code)) return e instanceof Error ? e.message : String(e);
    const line = e instanceof ApiError ? e.data?.line : undefined;
    return t(`projectFile.error.${code === "file_broken" && !line ? "file_broken_plain" : code}`, { line: String(line ?? "") });
  };
}

/** Choose the file, look at the differences, confirm them. */
export function ProjectFile({ projectId, teamId }: { projectId: string; teamId: string }) {
  const [round, setRound] = useState(0);
  const [asked, setAsked] = useState<{ input: ProjectFileInput; plan: ProjectFilePlan } | null>(null);
  const [result, setResult] = useState<ProjectFileResult | null>(null);
  const t = useT();
  const run = useFollowedRun(`project.file:${projectId}`);
  if (result) {
    return <Done projectId={projectId} plan={asked?.plan} result={result} onAgain={() => { setResult(null); setAsked(null); setRound((n) => n + 1); }} />;
  }
  return (
    <>
      {!asked && <FollowedRun run={run} title={t("progressRun.fileRunning")} pending={false} />}
      <div hidden={!!asked}>
        <Choose key={round} projectId={projectId} onCompared={(input, plan) => setAsked({ input, plan })} />
      </div>
      {asked && <Review {...asked} teamId={teamId} run={run} onCompared={(input, plan) => setAsked({ input, plan })} onBack={() => setAsked(null)} onDone={setResult} />}
    </>
  );
}

function Choose({ projectId, onCompared }: { projectId: string; onCompared: (input: ProjectFileInput, plan: ProjectFilePlan) => void }) {
  const t = useT();
  const errorText = useErrorText();
  const [file, setFile] = useState("");
  const [tooLarge, setTooLarge] = useState(false);
  const compare = useMutation({ mutationFn: (input: ProjectFileInput) => api.planProjectFile(input), onSuccess: (plan, input) => onCompared(input, plan) });
  const pick = async (chosen: File | undefined) => {
    compare.reset();
    const large = !!chosen && chosen.size > MAX_PROJECT_FILE_BYTES;
    setTooLarge(large);
    setFile(chosen && !large ? await chosen.text() : "");
  };
  return (
    <Card style={{ padding: 16 }}>
      <form onSubmit={(e) => { e.preventDefault(); if (file) compare.mutate({ projectId, file }); }} style={{ display: "grid", gap: 16 }}>
        <Field label={t("projectFile.file")} htmlFor="project-file" hint={t("projectFile.fileHint")}>
          <input id="project-file" type="file" accept=".yaml,.yml" disabled={compare.isPending} onChange={(e) => void pick(e.target.files?.[0])} style={{ minHeight: 44, fontSize: 13, maxWidth: "100%" }} />
        </Field>
        {tooLarge && <p role="alert" style={alert}>{t("projectFile.error.file_too_large")}</p>}
        <div><Btn type="submit" className="phone-wide" loading={compare.isPending} disabled={!file}>{t("projectFile.compare")}</Btn></div>
        {compare.isError && <p role="alert" style={alert}>{errorText(compare.error)}</p>}
      </form>
    </Card>
  );
}

function Review({ input, plan, teamId, run, onCompared, onBack, onDone }: { input: ProjectFileInput; plan: ProjectFilePlan; teamId: string; run: FollowedRunState; onCompared: (input: ProjectFileInput, plan: ProjectFilePlan) => void; onBack: () => void; onDone: (r: ProjectFileResult) => void }) {
  const t = useT();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const [doomed, setDoomed] = useState<ReadonlySet<string>>(new Set());
  const apply = useMutation({
    mutationFn: () => api.applyProjectFile({ ...input, fingerprint: plan.fingerprint, delete: [...doomed] }, run.begin()),
    onSuccess: (r) => {
      run.forget();
      for (const queryKey of [["apps"], ["databases"], ["projects"], ["project", input.projectId]]) void qc.invalidateQueries({ queryKey });
      onDone(r);
    },
    onError: run.refused,
  });
  const again = useMutation({ mutationFn: (i: ProjectFileInput) => api.planProjectFile(i), onSuccess: (p, i) => {
      apply.reset();
      setDoomed((had) => new Set(p.onlyHere.map((o) => o.ref).filter((ref) => had.has(ref))));
      onCompared(i, p);
    },
  });
  const { shown, same } = split(plan);
  const confirm = useConfirm();
  const start = async () => {
    const names = plan.onlyHere.filter((o) => doomed.has(o.ref)).map((o) => `${t(`projectFile.kind.${o.kind}`)} ${o.name} (${placeOf(o)})`).join(", ");
    if (!doomed.size || (await confirm({ title: t("projectFile.deleteTitle"), body: t("projectFile.deleteBody", { names }), danger: true, confirmLabel: t("projectFile.applyAndDelete", { count: doomed.size }) }))) apply.mutate();
  };
  const flip = (ref: string) =>
    setDoomed((had) => {
      const next = new Set(had);
      if (!next.delete(ref)) next.add(ref);
      return next;
    });
  const stale = apply.error instanceof ApiError && ["changed_since_plan", "not_deletable"].includes(apply.error.code ?? "");
  const nothing = !plan.changes && !doomed.size;
  const askServer = needsServer(plan) || !!input.serverId;
  return (
    <div style={{ display: "grid", gap: 16 }}>
      <SectionCard title={t("projectFile.differences")} desc={plan.fileProject ? t("projectFile.from", { name: plan.fileProject }) : undefined}>
        {askServer && <ServerChoice teamId={teamId} value={input.serverId ?? ""} busy={again.isPending} onChange={(serverId) => again.mutate({ ...input, serverId })} />}
        {again.isError && <p role="alert" style={alert}>{errorText(again.error)}</p>}
        {!plan.changes && !shown.length && <p style={text}>{t("projectFile.nothing")}</p>}
        <ul style={list}>{shown.map((i, n) => <Item key={`${i.kind}:${i.environment}:${i.name}:${n}`} item={i} />)}</ul>
        {same > 0 && <p style={{ ...small, marginTop: 16 }}>{t("projectFile.same", { count: same })}</p>}
      </SectionCard>
      {plan.onlyHere.length > 0 && (
        <SectionCard title={t("projectFile.onlyHere")} desc={t("projectFile.onlyHereHint")}>
          <ul style={{ ...list, gap: 6 }}>
            {plan.onlyHere.map((o) => (
              <li key={o.ref}>
                <Checkbox
                  checked={doomed.has(o.ref)}
                  onChange={() => flip(o.ref)}
                  label={<span style={{ overflowWrap: "anywhere" }}>{t(`projectFile.delete.${o.kind}`, { name: o.name, place: placeOf(o) })}</span>}
                />
              </li>
            ))}
          </ul>
        </SectionCard>
      )}
      <p style={text}>{t("projectFile.notDeployed")}</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {stale ? (
          <Btn className="phone-wide" loading={again.isPending} onClick={() => again.mutate(input)}>{t("projectFile.compareAgain")}</Btn>
        ) : (
          !nothing && (
            <Btn className="phone-wide" variant={doomed.size ? "danger" : "primary"} loading={apply.isPending} disabled={again.isPending} onClick={() => void start()}>
              {doomed.size ? t("projectFile.applyAndDelete", { count: doomed.size }) : t("projectFile.apply")}
            </Btn>
          )
        )}
        <Btn className="phone-wide" variant="ghost" disabled={apply.isPending || again.isPending} onClick={onBack}>{t("projectFile.back")}</Btn>
      </div>
      <FollowedRun run={run} title={t("progressRun.fileRunning")} pending={apply.isPending} />
      {apply.isError && <p role="alert" style={alert}>{errorText(apply.error)}</p>}
    </div>
  );
}

function ServerChoice({ teamId, value: chosen, busy, onChange }: { teamId: string; value: string; busy: boolean; onChange: (id: string) => void }) {
  const t = useT();
  const { data: servers = [] } = useQuery({ queryKey: ["servers"], queryFn: () => api.listServers() });
  return (
    <div style={{ marginBottom: 18, maxWidth: 360 }}>
      <Field label={t("projectFile.server")} htmlFor="project-file-server" hint={t("projectFile.serverHint")}>
        <Select id="project-file-server" value={chosen} disabled={busy} onChange={onChange} placeholder={t("common.select")} options={servers.filter((s) => s.teamId === teamId).map((s) => ({ value: s.id, label: s.name }))} />
      </Field>
    </div>
  );
}

const placeOf = (o: { app: string | null; environment: string }): string => (o.app ? `${o.environment} / ${o.app}` : o.environment);

const TONE = { create: "ok", change: "lapis", none: "muted", blocked: "warn" } as const;

function Item({ item: i }: { item: ProjectFileItem }) {
  const t = useT();
  return (
    <li style={{ display: "grid", gap: 8, minWidth: 0 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 10px", alignItems: "center" }}>
        <strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>{i.name}</strong>
        <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{[t(`projectFile.kind.${i.kind}`), i.environment].filter(Boolean).join(" · ")}</span>
        {i.action !== "none" && <Badge tone={TONE[i.action]}>{t(`projectFile.action.${i.action}`)}</Badge>}
      </div>
      {i.changes.length > 0 && (
        <dl style={{ margin: 0, display: "grid", gap: 8 }}>
          {i.changes.map((c) => (
            <div key={c.path} style={{ display: "grid", gap: 2, minWidth: 0 }}>
              <dt className="mono" style={{ fontSize: 12, fontWeight: 600, overflowWrap: "anywhere" }}>{c.path}</dt>
              {i.action !== "create" && <Value label={t("projectFile.now")} value={c.from} />}
              <Value label={i.action === "create" ? null : t("projectFile.then")} value={c.to} />
            </div>
          ))}
        </dl>
      )}
      <Open item={i} />
      {i.kept.length > 0 && (
        <details>
          <summary style={{ cursor: "pointer", fontSize: 12, minHeight: 44, display: "flex", alignItems: "center" }}>{t("projectFile.kept", { count: i.kept.length })}</summary>
          <p className="mono" style={small}>{i.kept.join(", ")}</p>
        </details>
      )}
    </li>
  );
}

/** What the file does not do for this resource: differences that stay, and values to enter. */
function Open({ item: i }: { item: Pick<ProjectFileItem, "notes" | "needs"> }) {
  const t = useT();
  return (
    <>
      {i.notes.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {i.notes.map((n, k) => (
            <li key={k} style={{ ...small, color: "var(--c-am)" }}><span className="mono">{n.path}</span>: {t(`projectFile.note.${n.code}`)}{n.message ? ` (${n.message})` : ""}</li>
          ))}
        </ul>
      )}
      {needsByKind(i.needs).map(([kind, names]) => (
        <p key={kind} style={small}><strong>{t(`projectFile.need.${kind}`)}:</strong> <span className="mono">{names.join(", ")}</span></p>
      ))}
    </>
  );
}

function Value({ label, value: v }: { label: string | null; value: string | null }) {
  const t = useT();
  return (
    <dd style={{ margin: 0, display: "grid", gridTemplateColumns: label ? "minmax(44px, auto) minmax(0, 1fr)" : "minmax(0, 1fr)", gap: 8 }}>
      {label && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{label}</span>}
      {v === null ? <em style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("projectFile.notSet")}</em> : <pre className="mono" style={value}>{v}</pre>}
    </dd>
  );
}

const HREF = { app: "/apps/", database: "/databases/" } as const;
const STATUS_TONE = { created: "ok", changed: "ok", unchanged: "muted", failed: "danger", blocked: "warn", deleted: "ok", skipped: "warn" } as const;

function Done({ projectId, plan, result, onAgain }: { projectId: string; plan: ProjectFilePlan | undefined; result: ProjectFileResult; onAgain: () => void }) {
  const t = useT();
  const planned = (i: ProjectFileResult["items"][number]) => plan?.items.find((p) => p.kind === i.kind && p.environment === i.environment && p.name === i.name);
  const rows = result.items.map((i) => ({ i, open: planned(i) })).filter(({ i, open }) => i.status !== "unchanged" || !!open?.notes.length || !!open?.needs.length);
  return (
    <div style={{ display: "grid", gap: 16 }}>
      <SectionCard title={t(result.complete ? "projectFile.done" : "projectFile.partly")} desc={t(result.complete ? "projectFile.notDeployed" : "projectFile.partlyHint")}>
        <ul style={list}>
          {rows.map(({ i, open }, n) => (
            <li key={n} style={{ display: "grid", gap: 4 }}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 10px", alignItems: "center" }}>
                {i.id && (i.kind === "app" || i.kind === "database") ? <Link href={`${HREF[i.kind]}${i.id}`} style={{ fontSize: 13, fontWeight: 600, overflowWrap: "anywhere" }}>{i.name}</Link> : <strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>{i.name}</strong>}
                <Badge tone={STATUS_TONE[i.status]}>{t(`projectFile.status.${i.status}`)}</Badge>
              </div>
              {open && <Open item={open} />}
              {i.problems.map((p, k) => <p key={k} style={{ ...small, color: "var(--c-r)" }}>{p.paths.length > 0 && <span className="mono">{p.paths.join(", ")}: </span>}{p.error}</p>)}
              {i.warnings.length > 0 && <p style={{ ...small, color: "var(--c-am)" }}>{t("projectFile.credentials")}</p>}
            </li>
          ))}
          {result.deleted.map((d) => (
            <li key={d.ref} style={{ display: "grid", gap: 4 }}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 10px", alignItems: "center" }}>
                <strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>{d.name}</strong>
                <Badge tone={STATUS_TONE[d.status]}>{t(d.status === "failed" ? "projectFile.status.notDeleted" : `projectFile.status.${d.status}`)}</Badge>
              </div>
              {d.error && <p style={{ ...small, color: "var(--c-r)" }}>{d.error}</p>}
            </li>
          ))}
        </ul>
      </SectionCard>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {!result.complete && <Btn className="phone-wide" onClick={onAgain}>{t("projectFile.again")}</Btn>}
        <Link href={`/projects/${projectId}`} style={{ fontSize: 13, minHeight: 44, display: "inline-flex", alignItems: "center" }}>{t("projectFile.toProject")}</Link>
      </div>
    </div>
  );
}
