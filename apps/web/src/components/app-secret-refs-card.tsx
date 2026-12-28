"use client";

import { useState } from "react";
import Link from "next/link";
import { Unlink } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import { useIsPro } from "../hooks/useIsPro";
import { Badge, Btn, EmptyState, SectionCard } from "./ui";
import { Select, fieldStyle } from "./form";
import { IconBtn } from "./icon-btn";
import { CheckInput, RadioInput } from "@/components/native-controls";

const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Light client check for a locator, Vault "<mount>/<path>#<field>" or Infisical "<project id>/<environment>/<folder>#<name>" — the hub is
// authoritative.
const locatorOk = (s: string) => s.includes("/") && /#[^#]+$/.test(s);
const pathOk = (s: string) => s.includes("/") && !s.includes("#");
const inputStyle = { ...fieldStyle, width: "100%", boxSizing: "border-box" } as const;
const FIELD_STATUS = { invalid: "apps.secretRefsFieldInvalid", single: "apps.secretRefsFieldSingle", database: "apps.secretRefsFieldDatabase" } as const;

/**
 * Bind an external secret-store value, or every field of a secret, into an app's env on every deploy (Pro). Only the locator is stored
 * here, never the value. Refs resolve on classic, compose AND swarm deploys, so this card is shown for all
 * non-preview apps (config-groups), unlike database-links which is classic-only.
 */
export function AppSecretRefsCard({ id, teamId, canWrite }: { id: string; teamId: string; canWrite: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const { ready, isPro } = useIsPro();
  const refs = useQuery({ queryKey: ["appSecretRefs", id], queryFn: () => api.getAppSecretRefs(id) });
  const providers = useQuery({ queryKey: ["secretProviders"], queryFn: () => api.listSecretProviders(), enabled: canWrite });

  const [providerId, setProviderId] = useState("");
  const [envVar, setEnvVar] = useState("");
  const [remoteKey, setRemoteKey] = useState("");
  const [wholePath, setWholePath] = useState(false);
  const [prefix, setPrefix] = useState("");
  const [onlyIfSame, setOnlyIfSame] = useState(false);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["appSecretRefs", id] });
    qc.invalidateQueries({ queryKey: ["secretProviders"] }); // refCount changed
    qc.invalidateQueries({ queryKey: ["app", id] });
  };
  const bind = useMutation({
    mutationFn: () =>
      api.bindAppSecret(
        id,
        wholePath
          ? { providerId, remoteKey: remoteKey.trim(), wholePath: true, prefix: prefix.trim() }
          : { providerId, envVar: envVar.trim(), remoteKey: remoteKey.trim(), ...(onlyIfSame ? { onlyIfSame: true } : {}) },
      ),
    onSuccess: () => { setProviderId(""); setEnvVar(""); setRemoteKey(""); setPrefix(""); fields.reset(); invalidate(); },
    meta: { successMessage: t("apps.secretRefsBound") },
  });
  const fields = useMutation({
    mutationFn: (input: { providerId: string; remoteKey: string; prefix: string }) => api.getAppSecretPathFields(id, input),
  });
  const unbind = useMutation({
    mutationFn: (refId: string) => api.unbindAppSecret(id, refId),
    onSuccess: invalidate,
    meta: { successMessage: t("apps.secretRefsUnbound") },
  });

  const list = refs.data ?? [];
  // The hub requires a same-team provider the caller can write; never offer cross-team/unusable names.
  const eligible = (providers.data ?? []).filter((p) => p.teamId === teamId && p.canWrite);
  const envInvalid = envVar.trim().length > 0 && (!ENV_RE.test(envVar.trim()) || envVar.trim().length > 128);
  const locInvalid = remoteKey.trim().length > 0 && !(wholePath ? pathOk : locatorOk)(remoteKey.trim());
  const prefixInvalid = prefix.trim().length > 0 && (!ENV_RE.test(prefix.trim()) || prefix.trim().length > 64);
  const incomplete = !providerId || !remoteKey.trim() || locInvalid || (wholePath ? prefixInvalid : !envVar.trim() || envInvalid);
  // The names shown belong to the input they were read for; any edit hides them.
  const asked = fields.variables;
  const current = !!asked && asked.providerId === providerId && asked.remoteKey === remoteKey.trim() && asked.prefix === prefix.trim();
  const gate = !ready || !isPro;
  const infisical = eligible.find((p) => p.id === providerId)?.kind === "infisical";

  return (
    <SectionCard
      title={t("apps.secretRefsTitle")}
      desc={t("apps.secretRefsDesc")}
      right={ready && !isPro && <Badge tone="gold">{t("common.pro")}</Badge>}
    >

      {ready && !isPro && <div style={{ fontSize: 12, color: "var(--c-tx2)", margin: "0 0 12px", lineHeight: 1.5 }}>{t("apps.secretRefsProHint")}</div>}

      {list.length === 0 ? (
        <EmptyState>{t("apps.secretRefsEmpty")}</EmptyState>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {list.map((r) => (
            <div key={r.refId} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 10px" }}>
              <code style={{ fontSize: 12, background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "1px 6px" }}>{r.envVar}</code>
              <span style={{ fontSize: 12, fontWeight: 600 }}>{r.providerName}</span>
              <Badge>{r.kind}</Badge>
              <code style={{ fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere" }}>{r.remoteKey}</code>
              {r.wholePath && <Badge>{t("apps.secretRefsWholePath")}</Badge>}
              {r.overridesAppEnv && <span style={{ fontSize: 12, color: "var(--c-am)" }}>{t("apps.secretRefsOverrides")}</span>}
              <span style={{ flex: 1 }} />
              {canWrite && (
                <IconBtn label={t("apps.secretRefsUnbind")} onClick={() => unbind.mutate(r.refId)} disabled={unbind.isPending} danger>
                  <Unlink size={14} />
                </IconBtn>
              )}
            </div>
          ))}
        </div>
      )}

      {canWrite && (
        eligible.length === 0 && ready && isPro ? (
          <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "12px 0 0", lineHeight: 1.5 }}>
            {t("apps.secretRefsNoProviders")} <Link href="/secret-providers" className="tg-textlink" style={{ color: "var(--c-a)" }}>{t("apps.secretRefsManageProviders")}</Link>
          </p>
        ) : (
          <fieldset disabled={gate} style={{ border: "none", padding: 0, margin: "12px 0 0", opacity: isPro ? 1 : 0.55 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <Select
                value={providerId}
                onChange={setProviderId}
                placeholder={t("apps.secretRefsPickProvider")}
                ariaLabel={t("apps.secretRefsPickProvider")}
                options={eligible.map((p) => ({ value: p.id, label: `${p.name} · ${p.kind}` }))}
                disabled={gate}
                style={{ minWidth: 200 }}
              />
              <div role="radiogroup" aria-label={t("apps.secretRefsMode")} style={{ display: "flex", flexWrap: "wrap", gap: 16, fontSize: 13 }}>
                {[false, true].map((whole) => (
                  <label key={String(whole)} style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer", minHeight: 32 }}>
                    <RadioInput
                      name="secretRefMode"
                      checked={wholePath === whole}
                      onChange={() => { setWholePath(whole); setRemoteKey(""); bind.reset(); fields.reset(); }}
                      disabled={gate}
                    />
                    {t(whole ? "apps.secretRefsModePath" : "apps.secretRefsModeOne")}
                  </label>
                ))}
              </div>
              {!wholePath && (
                <input
                  style={inputStyle}
                  placeholder={t("apps.secretRefsEnvVarPlaceholder")}
                  value={envVar}
                  onChange={(e) => setEnvVar(e.target.value)}
                  aria-label={t("apps.secretRefsEnvVar")}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={gate}
                />
              )}
              {!wholePath && (
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, lineHeight: 1.5, minHeight: 32, cursor: "pointer" }}>
                  <CheckInput checked={onlyIfSame} onChange={(e) => setOnlyIfSame(e.target.checked)} disabled={gate} />
                  {t("apps.secretRefsOnlyIfSame")}
                </label>
              )}
              {!wholePath && envInvalid && <span style={{ fontSize: 12, color: "var(--c-r)" }}>{t("apps.secretRefsEnvVarInvalid")}</span>}
              <input
                style={{ ...inputStyle, fontFamily: "var(--font-mono, monospace)" }}
                placeholder={t(infisical ? (wholePath ? "apps.secretRefsPathPlaceholderInfisical" : "apps.secretRefsLocatorPlaceholderInfisical") : wholePath ? "apps.secretRefsPathPlaceholder" : "apps.secretRefsLocatorPlaceholder")}
                value={remoteKey}
                onChange={(e) => setRemoteKey(e.target.value)}
                aria-label={t("apps.secretRefsLocator")}
                autoComplete="off"
                spellCheck={false}
                disabled={gate}
              />
              <span style={{ fontSize: 12, color: locInvalid ? "var(--c-r)" : "var(--c-tx3)", lineHeight: 1.5 }}>
                {infisical
                  ? t(wholePath ? "apps.secretRefsPathHintInfisical" : "apps.secretRefsLocatorHintInfisical")
                  : wholePath
                    ? t(locInvalid ? "apps.secretRefsPathInvalid" : "apps.secretRefsPathHint")
                    : t(locInvalid ? "apps.secretRefsLocatorInvalid" : "apps.secretRefsLocatorHint")}
              </span>
              {wholePath && (
                <>
                  <input
                    style={inputStyle}
                    placeholder={t("apps.secretRefsPrefixPlaceholder")}
                    value={prefix}
                    onChange={(e) => setPrefix(e.target.value)}
                    aria-label={t("apps.secretRefsPrefix")}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={gate}
                  />
                  {prefixInvalid && <span style={{ fontSize: 12, color: "var(--c-r)" }}>{t("apps.secretRefsEnvVarInvalid")}</span>}
                </>
              )}
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
                {wholePath && (
                  <Btn
                    variant="ghost"
                    onClick={() => fields.mutate({ providerId, remoteKey: remoteKey.trim(), prefix: prefix.trim() })}
                    disabled={gate || fields.isPending || incomplete}
                  >
                    {t("apps.secretRefsShowFields")}
                  </Btn>
                )}
                <Btn onClick={() => bind.mutate()} disabled={gate || bind.isPending || incomplete}>
                  {t("apps.secretRefsBind")}
                </Btn>
              </div>
              {wholePath && current && fields.data && (
                <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                  {fields.data.fields.map((f) => (
                    <li key={f.field} style={{ display: "flex", flexWrap: "wrap", gap: 8, fontSize: 12 }}>
                      <code style={{ overflowWrap: "anywhere" }}>{f.envVar}</code>
                      {f.status !== "ok" && <span style={{ color: f.status === "single" ? "var(--c-am)" : "var(--c-r)" }}>{t(FIELD_STATUS[f.status])}</span>}
                    </li>
                  ))}
                </ul>
              )}
              {wholePath && current && fields.isError && <div style={{ color: "var(--c-r)", fontSize: 12 }}>{(fields.error as Error).message}</div>}
              {bind.isError && <div style={{ color: "var(--c-r)", fontSize: 12 }}>{(bind.error as { code?: string }).code === "secret_ref.value_differs" ? t("apps.secretRefsDiffers") : (bind.error as { code?: string }).code === "secret_ref.build_time" ? t("apps.secretRefsBuildTime") : (bind.error as Error).message}</div>}
            </div>
          </fieldset>
        )
      )}
      {list.length > 0 && <div style={{ fontSize: 12, color: "var(--c-am)", marginTop: 10, lineHeight: 1.5 }}>{t("apps.secretRefsRedeploy")}</div>}
    </SectionCard>
  );
}
