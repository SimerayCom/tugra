"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useConfirm } from "../../../../components/confirm";
import { Btn } from "../../../../components/ui";
import { useT } from "../../../../i18n/provider";
import { api } from "../../../../lib/api";
import { envField } from "./app-detail-shared";
import { NativeSelect } from "@/components/native-controls";

const BY_HAND = "__by_hand__";

/**
 * The login an app's images are pulled with: one of the team's registries, or one written here. The hub never sends a password back, so the
 * card shows who the app is signed in as, and an empty password field changes nothing; only Remove takes the login away.
 */
export function RegistryLogin({ id, teamId, kind, registryUrl, registryUser, primary }: {
  id: string;
  teamId: string;
  /** What the login is for, in the hint: a build's base images, the images of a compose file, or the app's image. */
  kind: "build" | "compose" | "image";
  registryUrl: string | null;
  registryUser: string | null;
  /** This is the card's main action (no Git part above it). */
  primary: boolean;
}) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { data: registries = [], isPending } = useQuery({ queryKey: ["registries"], queryFn: () => api.listRegistries() });
  const team = registries.filter((r) => r.teamId === teamId);
  const [picked, setPicked] = useState("");
  const [url, setUrl] = useState("");
  const [user, setUser] = useState("");
  const [token, setToken] = useState("");
  const byHand = team.length === 0 || picked === BY_HAND;
  const ready = byHand ? !!user.trim() && !!token.trim() : !!picked;
  const done = () => {
    setPicked("");
    setUrl("");
    setUser("");
    setToken("");
    return qc.invalidateQueries({ queryKey: ["app", id] });
  };
  const save = useMutation({
    mutationFn: () => api.setAppCredentials(id, { registry: byHand ? { url: url.trim() || undefined, user: user.trim(), token: token.trim() } : { registryId: picked } }),
    onSuccess: done,
    meta: { successMessage: t("apps.regLogin.saved") },
  });
  const remove = useMutation({
    mutationFn: () => api.setAppCredentials(id, { registry: null }),
    onSuccess: done,
    meta: { successMessage: t("apps.regLogin.removed") },
  });
  const askRemove = async () => {
    if (remove.isPending) return;
    if (await confirm({ body: t("apps.regLogin.removeConfirm"), danger: true })) remove.mutate();
  };
  const field = (width: string): React.CSSProperties => ({ ...envField, flex: `1 1 ${width}`, minWidth: 0 });

  return (
    <div>
      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--c-tx)" }}>{t("apps.regLogin.title")}</div>
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "4px 0 8px" }}>{t(`apps.regLogin.hint_${kind}`)}</p>
      {registryUser && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 8 }}>
          <span style={{ fontSize: 13, color: "var(--c-tx2)", overflowWrap: "anywhere" }}>{t("apps.regLogin.current", { user: registryUser, host: registryUrl || "Docker Hub" })}</span>
          <Btn variant="dangerGhost" onClick={() => void askRemove()} loading={remove.isPending}>{t("apps.regLogin.remove")}</Btn>
        </div>
      )}
      {/* the fields wait for the list: they would be swapped for the choice while someone types in them */}
      {!isPending && <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {team.length > 0 && (
          <NativeSelect style={field("220px")} value={picked} onChange={(e) => setPicked(e.target.value)} aria-label={t("apps.regLogin.which")}>
            <option value="">{t(registryUser ? "apps.regLogin.change" : "apps.regLogin.choose")}</option>
            {team.map((r) => (
              <option key={r.id} value={r.id}>{`${r.name} (${r.username})`}</option>
            ))}
            <option value={BY_HAND}>{t("apps.regLogin.byHand")}</option>
          </NativeSelect>
        )}
        {byHand && (
          <>
            <input style={field("200px")} placeholder={t("apps.registryUrl")} value={url} onChange={(e) => setUrl(e.target.value)} aria-label={t("apps.registryUrl")} />
            <input style={field("150px")} autoComplete="off" placeholder={t("apps.registryUser")} value={user} onChange={(e) => setUser(e.target.value)} aria-label={t("apps.registryUser")} />
            <input style={field("160px")} type="password" autoComplete="new-password" placeholder={t("apps.registryToken")} value={token} onChange={(e) => setToken(e.target.value)} aria-label={t("apps.registryToken")} />
          </>
        )}
        <Btn variant={primary ? "primary" : "ghost"} onClick={() => save.mutate()} loading={save.isPending} disabled={!ready}>{t("apps.regLogin.use")}</Btn>
      </div>}
      {!byHand && picked && <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "6px 0 0" }}>{t("apps.regLogin.follows")}</p>}
    </div>
  );
}
