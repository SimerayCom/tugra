"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import type { ApiTokenScope } from "../../../lib/types";
import { useT } from "../../../i18n/provider";
import { Btn } from "../../../components/ui";

/** Grantable scopes in display order, with the i18n key stem and whether it's owner-only. `read` is the
 *  baseline every token carries (checkbox is checked + locked). */
export const SCOPE_OPTIONS: { key: ApiTokenScope; stem: string; ownerOnly: boolean }[] = [
  { key: "read", stem: "Read", ownerOnly: false },
  { key: "write", stem: "Write", ownerOnly: false },
  { key: "deploy", stem: "Deploy", ownerOnly: false },
  { key: "tests", stem: "Tests", ownerOnly: false },
  // deleting apps, databases, backups, monitors and scheduled tasks; every other delete still needs admin
  { key: "delete", stem: "Delete", ownerOnly: false },
  { key: "read:logs", stem: "ReadLogs", ownerOnly: false },
  { key: "read:secrets", stem: "ReadSecrets", ownerOnly: true },
  { key: "admin", stem: "Admin", ownerOnly: true },
];

/** What a token limited to one project may hold; the hub refuses anything else. */
const PROJECT_SCOPES: readonly ApiTokenScope[] = ["read", "read:logs"];

/** The kinds of token the form starts with. `project` is the default: the narrowest one. */
export type TokenKind = "project" | "mcp" | "custom";
const KINDS: { key: TokenKind; stem: string }[] = [
  { key: "project", stem: "Project" },
  { key: "mcp", stem: "Mcp" },
  { key: "custom", stem: "Custom" },
];

/** The expiry choices. `null` = never. Order is display order; the first is the default. */
export const EXPIRY_CHOICES: { value: string; days: number | null; label: string }[] = [
  { value: "90", days: 90, label: "tokenExpiry90" },
  { value: "30", days: 30, label: "tokenExpiry30" },
  { value: "365", days: 365, label: "tokenExpiry365" },
  { value: "never", days: null, label: "tokenExpiryNever" },
];

export const field: React.CSSProperties = {
  padding: "8px 10px", minHeight: 44, boxSizing: "border-box", background: "var(--c-el)", border: "1px solid var(--c-bd)",
  borderRadius: "var(--r1)", color: "var(--c-tx)", fontSize: 13, fontFamily: "inherit",
};

/** Create form: a kind of token first, then only what that kind needs. `project` and `mcp` have fixed access, so no scope picker. */
export function ApiTokenForm({
  isOwner,
  onCreated,
  onCancel,
}: {
  isOwner: boolean;
  onCreated: (token: string, kind: TokenKind) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [kind, setKind] = useState<TokenKind>("project");
  const mcp = kind === "mcp";
  const [typedName, setName] = useState<string | null>(null);
  const name = typedName ?? (mcp ? t("settings.tokenMcpName") : "");
  const [projectId, setProjectId] = useState("");
  const [limited, setLimited] = useState(false); // the custom kind's "Limit to a project"
  const byProject = kind === "project" || (kind === "custom" && limited);
  const [scopes, setScopes] = useState<ApiTokenScope[]>(["read"]);
  const [expiry, setExpiry] = useState(EXPIRY_CHOICES[0].value);

  const projects = useQuery({ queryKey: ["projects"], queryFn: () => api.listProjects(), enabled: byProject, retry: false });
  const teams = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams(), enabled: byProject, retry: false });
  // a Client sees projects in the customer portal only: a token cannot be made for one
  const list = (projects.data ?? []).filter((p) => !teams.data?.find((x) => x.id === p.teamId)?.clientAccess);
  const chosen = list.find((p) => p.id === projectId) ?? (list.length === 1 ? list[0] : undefined);
  // every team has its own "Default": the team's name tells two projects of one name apart
  const twice = (n: string) => list.filter((p) => p.name === n).length > 1;
  const teamName = (id: string) => teams.data?.find((x) => x.id === id)?.name;
  const optionLabel = (p: (typeof list)[number]) => (twice(p.name) && teamName(p.teamId) ? t("settings.tokenProjectOfTeam", { project: p.name, team: teamName(p.teamId)! }) : p.name);

  const noLogs = byProject && chosen?.canReadLogs === false;
  const logs = scopes.includes("read:logs") && !noLogs;
  const visibleScopes = SCOPE_OPTIONS.filter((s) => isOwner || !s.ownerOnly);
  const toggleScope = (key: ApiTokenScope) => {
    if (key === "read") return; // baseline, always on
    setScopes((prev) => (prev.includes(key) ? prev.filter((s) => s !== key) : [...prev, key]));
  };

  const create = useMutation({
    mutationFn: () => {
      // Keep display order and drop any scope the current user can't grant (owner-only guard, defence in depth).
      const granted: ApiTokenScope[] = mcp ? ["read"] : visibleScopes.filter((s) => scopes.includes(s.key) && (!byProject || PROJECT_SCOPES.includes(s.key)) && (s.key !== "read:logs" || logs)).map((s) => s.key);
      const days = EXPIRY_CHOICES.find((c) => c.value === expiry)?.days ?? null;
      if (byProject) return api.createApiToken(name.trim(), granted, days ?? undefined, chosen!.id);
      return days ? api.createApiToken(name.trim(), granted, days) : api.createApiToken(name.trim(), granted);
    },
    onSuccess: (res) => onCreated(res.token, byProject ? "project" : kind),
  });

  const pickKind = (k: TokenKind) => {
    setKind(k);
    setScopes(["read"]);
    create.reset();
  };
  const toggleLimit = (on: boolean) => {
    setLimited(on);
    if (on) setScopes((prev) => prev.filter((s) => PROJECT_SCOPES.includes(s)));
  };
  const ready = !!name.trim() && (!byProject || !!chosen);

  const idp = "tok-new";
  const label: React.CSSProperties = { fontSize: 12, fontWeight: 600 };

  return (
    <form
      aria-label={t("settings.tokenFormTitle")}
      onSubmit={(e) => { e.preventDefault(); if (ready && !create.isPending) create.mutate(); }}
      style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 12, padding: 14, background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r2)" }}
    >
      <fieldset style={{ border: "none", padding: 0, margin: 0, minWidth: 0 }}>
        <legend style={{ ...label, padding: 0, marginBottom: 6 }}>{t("settings.tokenKind")}</legend>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: 8 }}>
          {KINDS.map((k) => (
            <label key={k.key} style={{ display: "flex", gap: 10, alignItems: "flex-start", minHeight: 44, padding: "10px 12px", cursor: "pointer", background: "var(--c-bg)", border: `1px solid ${kind === k.key ? "var(--c-tx2)" : "var(--c-bd)"}`, borderRadius: "var(--r1)" }}>
              <input type="radio" name={`${idp}-kind`} checked={kind === k.key} onChange={() => pickKind(k.key)} aria-label={t(`settings.tokenKind${k.stem}`)} aria-describedby={`${idp}-kind-${k.key}`} style={{ marginTop: 3, width: 18, height: 18, accentColor: "var(--c-tx2)" }} />
              <span style={{ minWidth: 0 }}>
                <span style={{ display: "block", fontSize: 13, fontWeight: 600 }}>{t(`settings.tokenKind${k.stem}`)}</span>
                <span id={`${idp}-kind-${k.key}`} style={{ display: "block", fontSize: 12, color: "var(--c-tx3)" }}>{t(`settings.tokenKind${k.stem}Desc`)}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {kind === "custom" && (
        <label style={{ display: "flex", gap: 10, alignItems: "center", minHeight: 44, fontSize: 13, cursor: "pointer" }}>
          <input type="checkbox" role="switch" checked={limited} onChange={(e) => toggleLimit(e.target.checked)} style={{ width: 18, height: 18, accentColor: "var(--c-tx2)" }} />
          {t("settings.tokenLimit")}
        </label>
      )}

      {byProject && (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {projects.isError || (projects.isSuccess && list.length === 0) ? <span style={label}>{t("settings.tokenProject")}</span> : <label htmlFor={`${idp}-project`} style={label}>{t("settings.tokenProject")}</label>}
          {projects.isError ? (
            <div role="alert" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 12, color: "var(--c-r)" }}>
              {t("settings.tokenProjectsFailed")}
              <Btn variant="ghost" onClick={() => void projects.refetch()} style={{ minHeight: 44 }}>{t("errors.retry")}</Btn>
            </div>
          ) : projects.isSuccess && list.length === 0 ? (
            <Link href="/projects" style={{ fontSize: 13, color: "var(--c-lapis)", minHeight: 44, display: "inline-flex", alignItems: "center" }}>{t("settings.tokenNoProjects")}</Link>
          ) : (
            <select id={`${idp}-project`} value={chosen?.id ?? ""} disabled={!projects.isSuccess} onChange={(e) => setProjectId(e.target.value)} style={{ ...field, background: "var(--c-bg)", maxWidth: "100%" }} required>
              {!chosen && <option value="" disabled>{projects.isSuccess ? t("settings.tokenProjectChoose") : t("common.loading")}</option>}
              {list.map((p) => <option key={p.id} value={p.id}>{optionLabel(p)}</option>)}
            </select>
          )}
        </div>
      )}

      {kind === "project" && (
        <>
          <label style={{ display: "flex", gap: 10, alignItems: "center", minHeight: 44, fontSize: 13, cursor: noLogs ? "default" : "pointer", ...(noLogs ? { color: "var(--c-tx3)" } : {}) }}>
            <input type="checkbox" role="switch" checked={logs} disabled={noLogs} aria-describedby={noLogs ? `${idp}-nologs` : undefined} onChange={() => toggleScope("read:logs")} style={{ width: 18, height: 18, accentColor: "var(--c-tx2)" }} />
            {t("settings.tokenAllowLogs")}
          </label>
          {noLogs && <p id={`${idp}-nologs`} style={{ fontSize: 12, color: "var(--c-tx2)", margin: 0 }}>{t("settings.tokenNoLogs")}</p>}
          {chosen && (
            <div role="note" style={{ display: "flex", flexDirection: "column", gap: 4, padding: "10px 12px", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", fontSize: 12, color: "var(--c-tx2)" }}>
              <span>{t(logs ? "settings.tokenCanLogs" : "settings.tokenCan", { project: chosen.name })}</span>
              <span>{t("settings.tokenCannot")}</span>
            </div>
          )}
        </>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor={`${idp}-name`} style={label}>{t("settings.tokenNameLabel")}</label>
        <input id={`${idp}-name`} style={{ ...field, background: "var(--c-bg)" }} placeholder={t("settings.tokenName")} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} required />
      </div>

      {kind === "custom" && (
        <fieldset style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "10px 12px", margin: 0, minWidth: 0 }}>
          <legend style={{ fontSize: 12, fontWeight: 600, padding: "0 6px" }}>{t("settings.tokenScopes")}</legend>
          <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 8px" }}>{t("settings.tokenScopesHint")}</p>
          {limited && <p role="note" style={{ fontSize: 12, color: "var(--c-tx2)", margin: "0 0 8px" }}>{t("settings.tokenLimitNote")}</p>}
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {visibleScopes.map((s) => {
              const checked = s.key === "read" || (s.key === "read:logs" ? logs : scopes.includes(s.key));
              const closed = (limited && !PROJECT_SCOPES.includes(s.key)) || (s.key === "read:logs" && noLogs);
              const locked = s.key === "read" || closed;
              return (
                <label key={s.key} style={{ display: "flex", gap: 10, alignItems: "flex-start", cursor: locked ? "default" : "pointer", fontSize: 13, minHeight: 44, padding: "6px 0", ...(closed ? { color: "var(--c-tx3)" } : {}) }}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={locked}
                    onChange={() => toggleScope(s.key)}
                    style={{ marginTop: 3, width: 18, height: 18, accentColor: "var(--c-a)" }}
                  />
                  <span style={{ minWidth: 0 }}>
                    <span style={{ fontWeight: 600 }}>{t(`settings.scope${s.stem}`)}</span>
                    {s.ownerOnly && <span style={{ fontSize: 12, color: "var(--c-am)", marginLeft: 6, textTransform: "uppercase", letterSpacing: "0.04em" }}>{t("settings.scopeOwnerOnly")}</span>}
                    <span style={{ display: "block", fontSize: 12, color: "var(--c-tx3)" }}>{t(`settings.scope${s.stem}Desc`)}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <label htmlFor={`${idp}-expiry`} style={label}>{t("settings.tokenExpiryDays")}</label>
        <select id={`${idp}-expiry`} style={{ ...field, background: "var(--c-bg)", maxWidth: 260 }} value={expiry} onChange={(e) => setExpiry(e.target.value)}>
          {EXPIRY_CHOICES.map((c) => <option key={c.value} value={c.value}>{t(`settings.${c.label}`)}</option>)}
        </select>
        {expiry === "never" && <span role="note" style={{ fontSize: 12, color: "var(--c-am)" }}>{t("settings.tokenExpiryNeverHint")}</span>}
      </div>

      {create.isError && (
        <div role="alert" style={{ color: "var(--c-r)", fontSize: 12 }}>
          {create.error instanceof Error && create.error.message ? create.error.message : t("settings.tokenCreateFailed")}
        </div>
      )}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Btn type="submit" loading={create.isPending} disabled={!ready} style={{ minHeight: 44 }}>
          {t("settings.tokenCreateOpen")}
        </Btn>
        <Btn variant="ghost" onClick={onCancel} style={{ minHeight: 44 }}>{t("common.cancel")}</Btn>
      </div>
    </form>
  );
}
