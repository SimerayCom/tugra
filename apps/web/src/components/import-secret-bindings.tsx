"use client";

import { useState } from "react";
import { useT } from "../i18n/provider";
import { Btn } from "./ui";
import { Field, Select, TextInput } from "./form";
import { TextBtn } from "./choice";
import type { ImportMappingItem, ImportSecretBinding, SecretProvider } from "../lib/types";

/** The values of one import item that are read from a secret store instead of copied: what is chosen, and one short form to add another.
 *  Only names, store names and locators are shown: the screen never holds a value. */
export function ImportSecretBindings({
  idBase,
  kind,
  envKeys,
  entry,
  stores,
  disabled,
  onSecret,
  onPassword,
}: {
  idBase: string;
  kind: "app" | "database";
  /** The source's variable names (apps). */
  envKeys: string[];
  entry?: ImportMappingItem;
  stores: SecretProvider[];
  disabled?: boolean;
  onSecret: (key: string, from: ImportSecretBinding | null) => void;
  /** Databases only. */
  onPassword?: (from: ImportSecretBinding | null) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [storeId, setStoreId] = useState("");
  const [remoteKey, setRemoteKey] = useState("");

  const chosen: Array<[string, ImportSecretBinding]> = kind === "app" ? Object.entries(entry?.secrets ?? {}) : entry?.passwordFrom ? [["", entry.passwordFrom]] : [];
  const free = envKeys.filter((k) => !entry?.secrets?.[k]);
  const canAdd = !disabled && stores.length > 0 && (kind === "app" ? free.length > 0 : !entry?.passwordFrom);
  if (!chosen.length && !canAdd) return null;

  const store = stores.find((s) => s.id === storeId) ?? stores[0];
  const variable = free.includes(key) ? key : (free[0] ?? "");
  const infisical = store?.kind === "infisical";
  const storeName = (id: string) => stores.find((s) => s.id === id)?.name ?? t("import.review.secrets.unknownStore");

  const add = () => {
    if (!store || !remoteKey.trim()) return;
    const from = { providerId: store.id, remoteKey: remoteKey.trim() };
    if (kind === "app") onSecret(variable, from);
    else onPassword?.(from);
    setRemoteKey("");
    setOpen(false);
  };

  return (
    <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
      {chosen.length > 0 && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 4 }}>
          {chosen.map(([name, from]) => (
            <li key={name} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 12 }}>
              <span style={{ flex: "1 1 200px", minWidth: 0, wordBreak: "break-all" }}>
                {kind === "app"
                  ? t("import.review.secrets.variableFrom", { key: name, store: storeName(from.providerId), locator: from.remoteKey })
                  : t("import.review.secrets.passwordFrom", { store: storeName(from.providerId), locator: from.remoteKey })}
              </span>
              <TextBtn onClick={() => (kind === "app" ? onSecret(name, null) : onPassword?.(null))} className="min-h-6 text-xs text-foreground underline">
                {kind === "app" ? t("import.review.secrets.copyVariable", { key: name }) : t("import.review.secrets.copyPassword")}
              </TextBtn>
            </li>
          ))}
        </ul>
      )}
      {canAdd && !open && (
        <div>
          <TextBtn onClick={() => setOpen(true)} className="min-h-6 text-xs text-foreground underline">
            {kind === "app" ? t("import.review.secrets.addVariable") : t("import.review.secrets.addPassword")}
          </TextBtn>
        </div>
      )}
      {canAdd && open && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 8, alignItems: "start" }}>
          {kind === "app" && (
            <Field label={t("import.review.secrets.variable")} htmlFor={`${idBase}-secret-key`}>
              <Select id={`${idBase}-secret-key`} value={variable} onChange={setKey} style={{ minHeight: 44 }} options={free.map((k) => ({ value: k, label: k }))} />
            </Field>
          )}
          <Field label={t("import.review.secrets.store")} htmlFor={`${idBase}-secret-store`}>
            <Select id={`${idBase}-secret-store`} value={store?.id ?? ""} onChange={setStoreId} style={{ minHeight: 44 }} options={stores.map((s) => ({ value: s.id, label: s.name }))} />
          </Field>
          <Field
            label={t("import.review.secrets.locator")}
            htmlFor={`${idBase}-secret-locator`}
            hint={t(infisical ? "import.review.secrets.locatorHintInfisical" : "import.review.secrets.locatorHint")}
          >
            <TextInput
              id={`${idBase}-secret-locator`}
              mono
              style={{ minHeight: 44 }}
              value={remoteKey}
              autoComplete="off"
              spellCheck={false}
              placeholder={t(infisical ? "import.review.secrets.locatorExampleInfisical" : "import.review.secrets.locatorExample")}
              onChange={(e) => setRemoteKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") add();
              }}
            />
          </Field>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignSelf: "end" }}>
            <Btn variant="ghost" onClick={add} disabled={!remoteKey.trim()}>{t("import.review.secrets.use")}</Btn>
            <Btn variant="ghost" onClick={() => setOpen(false)}>{t("import.review.secrets.cancel")}</Btn>
          </div>
        </div>
      )}
      {kind === "database" && (chosen.length > 0 || open) && <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("import.review.secrets.passwordHint")}</div>}
      {kind === "app" && (chosen.length > 0 || open) && <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("import.review.secrets.variableHint")}</div>}
    </div>
  );
}
