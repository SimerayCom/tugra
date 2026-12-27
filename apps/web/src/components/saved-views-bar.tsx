"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Users } from "lucide-react";
import { api } from "../lib/api";
import { teamLabel } from "../lib/fleet";
import { useT } from "../i18n/provider";
import { useToast } from "../components/toast";
import type { SavedView, ServerStatus } from "../lib/types";
import { ActivitySpinner, Btn } from "./ui";
import { Button } from "@/components/shadcn/button";
import { TextBtn } from "./choice";
import { NativeSelect } from "@/components/native-controls";

/** Named fleet filters: save current status+tags (personal or shared with a team), re-apply, delete. */
export function SavedViewsBar({
  status,
  tags,
  onApply,
}: {
  status: ServerStatus | null;
  tags: string[];
  onApply: (v: SavedView) => void;
}) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const { data: views = [] } = useQuery({ queryKey: ["savedViews"], queryFn: () => api.listSavedViews() });
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [target, setTarget] = useState(""); // "" = personal, else teamId

  const invalidate = () => qc.invalidateQueries({ queryKey: ["savedViews"] });
  const create = useMutation({
    mutationFn: () => api.createSavedView({ name: name.trim(), status, tags, teamId: target || undefined }),
    onSuccess: () => { setName(""); setTarget(""); setSaving(false); invalidate(); },
  });
  const del = useMutation({
    mutationFn: (id: string) => api.deleteSavedView(id),
    onSuccess: (_r, id) => { invalidate(); toast(t("common.deletedNamed", { name: views.find((v) => v.id === id)?.name ?? "" }), "success"); },
  });

  const inputStyle: React.CSSProperties = { fontSize: 12, padding: "4px 10px", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: 999, color: "var(--c-tx)" };

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
      {views.map((v) => (
        <span key={v.id} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, border: "1px solid var(--c-bd)", borderRadius: 999, padding: "2px 4px 2px 11px" }}>
          {v.teamId && <Users size={11} color="var(--c-tx3)" aria-label={teamLabel(teams, v.teamId)} />}
          <TextBtn onClick={() => onApply(v)} title={v.teamId ? teamLabel(teams, v.teamId) : undefined} className="text-xs text-muted-foreground">{v.name}</TextBtn>
          {v.canDelete && (
            <Button variant="ghost" size="icon-xs" aria-label={t("common.delete")} disabled={del.isPending && del.variables === v.id} aria-busy={(del.isPending && del.variables === v.id) || undefined} onClick={() => del.mutate(v.id)} className="cursor-pointer text-sm leading-none text-(--c-tx3)">{del.isPending && del.variables === v.id ? <ActivitySpinner size={10} /> : "×"}</Button>
          )}
        </span>
      ))}
      {saving ? (
        <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(); }} style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t("servers.viewName")} maxLength={40} style={inputStyle} />
          {teams.length > 0 && (
            <NativeSelect value={target} onChange={(e) => setTarget(e.target.value)} aria-label={t("servers.viewShareWith")} style={inputStyle}>
              <option value="">{t("servers.viewPersonal")}</option>
              {teams.map((tm) => <option key={tm.id} value={tm.id}>{tm.name}</option>)}
            </NativeSelect>
          )}
          <Btn type="submit" variant="ghost" disabled={!name.trim() || create.isPending}>{t("servers.save")}</Btn>
          <TextBtn onClick={() => { setSaving(false); setName(""); setTarget(""); }} className="text-xs text-(--c-tx3)">{t("bulk.close")}</TextBtn>
        </form>
      ) : (
        <Button variant="outline" size="xs" onClick={() => setSaving(true)} className="cursor-pointer rounded-full border-dashed px-3 text-muted-foreground dark:bg-(--c-el) pointer-coarse:rounded-xl">+ {t("servers.saveView")}</Button>
      )}
    </div>
  );
}
