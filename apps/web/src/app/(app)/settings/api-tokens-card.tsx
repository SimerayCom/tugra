"use client";

import React, { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, TriangleAlert } from "lucide-react";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";
import { relativeTime } from "../../../lib/fleet";
import { useT } from "../../../i18n/provider";
import { useToast } from "../../../components/toast";
import { ActivitySpinner, Badge, Btn, Card, EmptyState } from "../../../components/ui";
import { tokenExpiry } from "../../../lib/api-token-expiry";
import type { ApiToken, ApiTokenScope } from "../../../lib/types";
import { useConfirm } from "../../../components/confirm";
import { ApiTokenForm, SCOPE_OPTIONS, field, type TokenKind } from "./api-token-form";
import { ApiTokenNarrow, ApiTokenRenew } from "./api-token-edit";
import { ApiTokenReveal } from "./api-token-reveal";
import { ApiTokenUsage } from "./api-token-usage";
import { formatDate, formatDateTime } from "../../../lib/format-time";

/** Shown to the instance owner when token access is switched off: every token would be rejected. */
function ApiOffNotice() {
  const t = useT();
  const qc = useQueryClient();
  const { user } = useAuth();
  const isOwner = !!user?.isInstanceOwner;
  const { data } = useQuery({
    queryKey: ["instanceSettings"],
    queryFn: () => api.getInstanceSettings(),
    enabled: isOwner,
    refetchOnWindowFocus: false,
  });
  const turnOn = useMutation({
    mutationFn: () => api.updateInstanceSettings({ apiEnabled: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["instanceSettings"] }),
  });
  if (!isOwner || !data || data.apiEnabled) return null;
  return (
    <div role="status" style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 12, padding: "10px 12px", border: "1px solid var(--c-am)", borderRadius: "var(--r1)", background: "color-mix(in srgb, var(--c-am) 10%, transparent)", fontSize: 13 }}>
      <TriangleAlert size={16} aria-hidden style={{ color: "var(--c-am)", flexShrink: 0 }} />
      <span style={{ flex: "1 1 220px" }}>{t("settings.apiOffNotice")}</span>
      <Btn onClick={() => turnOn.mutate()} loading={turnOn.isPending} style={{ minHeight: 44 }}>{t("settings.apiOffTurnOn")}</Btn>
      {turnOn.isError && <span role="alert" style={{ flexBasis: "100%", fontSize: 12, color: "var(--c-r)" }}>{t("settings.apiOffFailed")}</span>}
    </div>
  );
}

export function ApiTokensCard() {
  const t = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const { user } = useAuth();
  const isOwner = !!user?.isInstanceOwner;
  const { data: tokens = [] } = useQuery({ queryKey: ["apiTokens"], queryFn: () => api.listApiTokens() });
  const [creating, setCreating] = useState(false);
  const [fresh, setFresh] = useState<{ token: string; kind: TokenKind } | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [usageOpen, setUsageOpen] = useState<string | null>(null);
  const [edit, setEdit] = useState<{ id: string; what: "renew" | "narrow" } | null>(null);

  const revoke = useMutation({
    mutationFn: (id: string) => api.deleteApiToken(id),
    onSuccess: (_r, id) => {
      void qc.invalidateQueries({ queryKey: ["apiTokens"] });
      toast(t("common.revokedNamed", { name: tokens.find((tk) => tk.id === id)?.name ?? "" }), "success");
    },
  });
  const rename = useMutation({
    mutationFn: (v: { id: string; name: string }) => api.renameApiToken(v.id, v.name),
    onSuccess: () => {
      setRenaming(null);
      qc.invalidateQueries({ queryKey: ["apiTokens"] });
    },
  });
  const rotate = useMutation({
    mutationFn: (v: { id: string; days?: number | null }) => (v.days === undefined ? api.rotateApiToken(v.id) : api.rotateApiToken(v.id, v.days)),
    onSuccess: (res) => {
      setCreating(false);
      setEdit(null);
      setFresh({ token: res.token, kind: "custom" });
      qc.invalidateQueries({ queryKey: ["apiTokens"] });
      qc.invalidateQueries({ queryKey: ["apiTokenUsage", res.view.id] });
    },
  });

  const narrow = useMutation({
    mutationFn: (v: { id: string; scopes: ApiTokenScope[] }) => api.narrowApiToken(v.id, v.scopes),
    onSuccess: () => {
      setEdit(null);
      void qc.invalidateQueries({ queryKey: ["apiTokens"] });
    },
  });
  const openEdit = (id: string, what: "renew" | "narrow") => {
    rotate.reset();
    narrow.reset();
    setEdit(edit?.id === id && edit.what === what ? null : { id, what });
  };
  const failure = (e: unknown) => (e ? (e instanceof Error && e.message ? e.message : t("settings.tokenChangeFailed")) : null);

  const scopeLabel = (sc: string) => {
    const o = SCOPE_OPTIONS.find((s) => s.key === sc);
    return o ? t(`settings.scope${o.stem}`) : sc;
  };

  const linkBtn: React.CSSProperties = { background: "transparent", border: "none", color: "var(--c-lapis)", fontSize: 12, cursor: "pointer", fontFamily: "inherit" };

  const expiryNode = (tk: ApiToken) => {
    const ex = tokenExpiry(tk.expiresAt);
    if (ex.state === "none") return <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("settings.tokenNoExpiry")}</span>;
    if (ex.state === "expired") return <Badge tone="danger">{t("settings.tokenExpired")}</Badge>;
    if (ex.state === "soon") return <Badge tone="warn">{ex.days === 1 ? t("settings.tokenDayLeft") : t("settings.tokenDaysLeft", { n: ex.days })}</Badge>;
    return <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("settings.tokenExpires", { date: formatDate(tk.expiresAt!) })}</span>;
  };

  return (
    <Card style={{ padding: 18 }}>
      <div style={{ fontWeight: 600, marginBottom: 2 }}>{t("settings.apiTokens")}</div>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "0 0 12px" }}>{t("settings.apiTokensDesc")}</p>

      <ApiOffNotice />

      {!creating && <Btn onClick={() => { setFresh(null); setCreating(true); }} style={{ minHeight: 44 }}>{t("settings.tokenCreateOpen")}</Btn>}

      {creating && (
        <ApiTokenForm
          isOwner={isOwner}
          onCancel={() => setCreating(false)}
          onCreated={(token, kind) => {
            setFresh({ token, kind });
            setCreating(false);
            qc.invalidateQueries({ queryKey: ["apiTokens"] });
          }}
        />
      )}

      {fresh && <ApiTokenReveal token={fresh.token} kind={fresh.kind} onDone={() => setFresh(null)} />}

      {tokens.length > 0 && (
        <div style={{ marginTop: 14 }}>
          <table className="tok-table" aria-label={t("settings.tokenListLabel")}>
            <thead>
              <tr>
                <th scope="col">{t("settings.tokenColName")}</th>
                <th scope="col">{t("settings.tokenColAccess")}</th>
                <th scope="col">{t("settings.tokenColLastUsed")}</th>
                <th scope="col">{t("settings.tokenColExpires")}</th>
                <th scope="col">{t("settings.tokenColCreatedBy")}</th>
                <th scope="col">{t("settings.tokenColActions")}</th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((tk) => {
                const life = tokenExpiry(tk.expiresAt).state;
                const expired = life === "expired";
                const editOpen = edit?.id === tk.id ? edit.what : null;
                const editing = renaming?.id === tk.id;
                const showUsage = usageOpen === tk.id;
                const orphan = !!tk.project && tk.project.name === null; // its project was deleted: the hub refuses the token
                return (
                  <React.Fragment key={tk.id}>
                    <tr>
                      <td data-label={t("settings.tokenColName")}>
                        {editing ? (
                          <form
                            onSubmit={(e) => { e.preventDefault(); if (renaming.name.trim()) rename.mutate({ id: tk.id, name: renaming.name.trim() }); }}
                            style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}
                          >
                            <input
                              autoFocus
                              style={{ ...field, padding: "4px 8px", minHeight: 36 }}
                              aria-label={t("settings.tokenRenameLabel")}
                              value={renaming.name}
                              maxLength={100}
                              onChange={(e) => setRenaming({ id: tk.id, name: e.target.value })}
                              onKeyDown={(e) => { if (e.key === "Escape") setRenaming(null); }}
                            />
                            <button type="submit" className="tok-act" disabled={rename.isPending || !renaming.name.trim()} style={linkBtn}>{t("common.save")}</button>
                            <button type="button" className="tok-act" onClick={() => setRenaming(null)} style={{ ...linkBtn, color: "var(--c-tx3)" }}>{t("common.cancel")}</button>
                          </form>
                        ) : (
                          <span>
                            <span style={{ fontWeight: 600 }}>{tk.name}</span>
                            <span className="mono" style={{ display: "block", fontSize: 11, color: "var(--c-tx3)" }}>{tk.prefix}…</span>
                          </span>
                        )}
                      </td>
                      <td data-label={t("settings.tokenColAccess")}>
                        <span style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
                          {orphan && <span style={{ display: "inline-flex", gap: 6, alignItems: "center", fontSize: 12, color: "var(--c-am)" }}><TriangleAlert size={14} aria-hidden style={{ flexShrink: 0 }} />{t("settings.tokenOrphan")}</span>}
                          {!orphan && tk.project && <><Badge>{t("settings.tokenProjectBadge", { name: tk.project.name! })}</Badge><Badge>{t("settings.tokenReadOnly")}</Badge></>}
                          {!orphan && tk.scopes.filter((sc) => !tk.project || sc !== "read").map((sc) => (
                            <span key={sc} title={sc} style={{ fontSize: 11, padding: "1px 7px", borderRadius: 999, background: "var(--c-el)", border: "1px solid var(--c-bd)", color: "var(--c-tx2)" }}>{scopeLabel(sc)}</span>
                          ))}
                        </span>
                      </td>
                      <td data-label={t("settings.tokenColLastUsed")} style={{ fontSize: 12, color: "var(--c-tx3)" }}>
                        {tk.lastUsedAt ? <span title={formatDateTime(tk.lastUsedAt)}>{relativeTime(tk.lastUsedAt, t)}</span> : t("settings.tokenNever")}
                      </td>
                      <td data-label={t("settings.tokenColExpires")}>{expiryNode(tk)}</td>
                      <td data-label={t("settings.tokenColCreatedBy")} style={{ fontSize: 12, color: "var(--c-tx3)", wordBreak: "break-word" }}>
                        {tk.createdBy ? (tk.createdBy.name || tk.createdBy.email) : t("settings.tokenUnknown")}
                      </td>
                      <td data-label={t("settings.tokenColActions")}>
                        <span style={{ display: "flex", gap: 2, flexWrap: "wrap", alignItems: "center" }}>
                          <button type="button" className="tok-act" aria-expanded={showUsage} onClick={() => setUsageOpen(showUsage ? null : tk.id)} aria-label={t("settings.tokenUsageNamed", { name: tk.name })} style={linkBtn}>
                            {t("settings.tokenUsage")}
                          </button>
                          {!editing && (
                            <button type="button" className="tok-act" onClick={() => setRenaming({ id: tk.id, name: tk.name })} aria-label={t("settings.tokenRenameNamed", { name: tk.name })} style={linkBtn}>
                              {t("settings.tokenRename")}
                            </button>
                          )}
                          {!orphan && (expired || life === "soon") && (
                            <button type="button" className="tok-act" aria-expanded={editOpen === "renew"} onClick={() => openEdit(tk.id, "renew")} aria-label={t("settings.tokenRenewNamed", { name: tk.name })} style={linkBtn}>
                              {t("settings.tokenRenew")}
                            </button>
                          )}
                          {!orphan && !expired && tk.scopes.some((sc) => sc !== "read") && (
                            <button type="button" className="tok-act" aria-expanded={editOpen === "narrow"} onClick={() => openEdit(tk.id, "narrow")} aria-label={t("settings.tokenNarrowNamed", { name: tk.name })} style={linkBtn}>
                              {t("settings.tokenNarrow")}
                            </button>
                          )}
                          {!expired && !orphan && (
                            <button
                              type="button"
                              className="tok-act"
                              disabled={rotate.isPending}
                              onClick={async () => { if (await confirm({ title: t("settings.tokenRotateTitle"), body: t("settings.tokenRotateBody", { name: tk.name }), danger: true })) rotate.mutate({ id: tk.id }); }}
                              aria-label={t("settings.tokenRotateNamed", { name: tk.name })}
                              style={linkBtn}
                            >
                              {t("settings.tokenRotate")}
                            </button>
                          )}
                          <button type="button" className="tok-act" disabled={revoke.isPending && revoke.variables === tk.id} aria-busy={(revoke.isPending && revoke.variables === tk.id) || undefined} onClick={async () => { if (await confirm({ body: t("common.deleteNamedConfirm", { name: tk.name }), danger: true })) revoke.mutate(tk.id); }} style={{ ...linkBtn, color: "var(--c-r)", display: "inline-flex", alignItems: "center", gap: 6 }}>
                            {revoke.isPending && revoke.variables === tk.id && <ActivitySpinner />}
                            {orphan ? t("common.remove") : t("settings.revoke")}
                          </button>
                        </span>
                      </td>
                    </tr>
                    {editOpen && !orphan && (
                      <tr className="tok-usage-row">
                        <td colSpan={6}>
                          {editOpen === "renew" ? (
                            <ApiTokenRenew token={tk} pending={rotate.isPending} error={failure(rotate.error)} onRenew={(days) => rotate.mutate({ id: tk.id, days })} onCancel={() => setEdit(null)} />
                          ) : (
                            <ApiTokenNarrow token={tk} pending={narrow.isPending} error={failure(narrow.error)} onNarrow={(scopes) => narrow.mutate({ id: tk.id, scopes })} onCancel={() => setEdit(null)} />
                          )}
                        </td>
                      </tr>
                    )}
                    {showUsage && (
                      <tr className="tok-usage-row">
                        <td colSpan={6}><ApiTokenUsage tokenId={tk.id} /></td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {tokens.length === 0 && (
        <div style={{ marginTop: 12 }}>
          <EmptyState icon={KeyRound} title={t("settings.noTokensTitle")}>{t("settings.noTokens")}</EmptyState>
        </div>
      )}
    </Card>
  );
}
