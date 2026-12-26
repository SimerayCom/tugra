"use client";

import React, { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ensureHubPublicUrl, hubPublicUrl } from "../../../lib/api";
import { copyText } from "../../../lib/clipboard";
import { claudeMcpAddCommand, cliLoginCommand } from "../../../lib/mcp-command";
import type { TokenKind } from "./api-token-form";
import { useT } from "../../../i18n/provider";
import { useToast } from "../../../components/toast";
import { useConfirm } from "../../../components/confirm";
import { Btn } from "../../../components/ui";

/**
 * The one-time reveal of a fresh secret. It stays on screen until the user confirms; closing without having
 * copied asks first, because the hub never shows the token again. For the MCP and the one-project
 * tokens it also offers the ready-to-run `claude mcp add` command (which embeds the token, so copying it counts as saving it), and for the
 * latter the CLI sign-in (which asks for the token, so copying it does not).
 */
export function ApiTokenReveal({ token, kind, onDone }: { token: string; kind: TokenKind; onDone: () => void }) {
  const t = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const mcp = kind !== "custom";
  const cli = kind === "project";
  const [copied, setCopied] = useState<"token" | "command" | "cli" | null>(null);
  const [saved, setSaved] = useState(false);
  // The hub's public origin (the SPA's own origin can differ in the two-port quick start).
  const { data: origin, isFetched } = useQuery({ queryKey: ["hubPublicUrl"], queryFn: () => ensureHubPublicUrl(), enabled: mcp, staleTime: Infinity });
  const command = claudeMcpAddCommand(origin ?? hubPublicUrl(), token);
  // Never offer a copyable command until the hub origin has resolved (the SPA origin may be the wrong port).
  // Once the lookup has settled (even empty) the best-known origin is used.
  const commandReady = isFetched;

  useEffect(() => {
    setCopied(null);
    setSaved(false);
  }, [token]);

  const login = cliLoginCommand(origin ?? hubPublicUrl());
  const copy = async (what: "token" | "command" | "cli") => {
    const ok = await copyText(what === "token" ? token : what === "cli" ? login : command);
    toast(ok ? t("common.copied") : t("common.copyFailed"), ok ? "success" : "error");
    if (ok) {
      setCopied(what);
      if (what !== "cli") setSaved(true);
    }
  };

  const done = async () => {
    if (!saved && !(await confirm({ title: t("settings.tokenCloseTitle"), body: t("settings.tokenCloseBody"), confirmLabel: t("settings.tokenCloseConfirm"), danger: true }))) return;
    onDone();
  };

  const box: React.CSSProperties = { display: "flex", gap: 8, alignItems: "stretch", flexWrap: "wrap" };
  const code: React.CSSProperties = { flex: "1 1 220px", minWidth: 0, fontSize: 12, wordBreak: "break-all", background: "var(--c-bg)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "8px 10px" };

  return (
    <section aria-label={t("settings.tokenRevealTitle")} style={{ marginTop: 12, padding: 14, background: "var(--c-el)", border: "1px solid var(--c-a)", borderRadius: "var(--r2)", display: "flex", flexDirection: "column", gap: 10 }}>
      <div>
        <div style={{ fontWeight: 600 }}>{t("settings.tokenRevealTitle")}</div>
        <div style={{ fontSize: 12, color: "var(--c-am)" }}>{t("settings.tokenRevealHint")}</div>
      </div>

      <div style={box}>
        <code className="mono" aria-label={t("settings.tokenRevealValue")} style={code}>{token}</code>
        <Btn variant={copied === "token" ? "ghost" : "primary"} onClick={() => void copy("token")} style={{ minHeight: 44 }}>
          {copied === "token" ? t("settings.tokenCopied") : t("settings.tokenCopy")}
        </Btn>
      </div>

      {cli && (
        <div>
          <div style={{ fontSize: 13, fontWeight: 600 }}>{t("settings.tokenCliTitle")}</div>
          <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 6 }}>{t("settings.tokenCliHint")}</div>
          <div style={box}>
            <code className="mono" aria-label={t("settings.tokenCliLabel")} style={code}>{commandReady ? login : t("common.loading")}</code>
            <Btn variant="ghost" disabled={!commandReady} onClick={() => void copy("cli")} aria-label={t("settings.tokenCopyCli")} style={{ minHeight: 44 }}>
              {copied === "cli" ? t("settings.tokenCopied") : t("settings.tokenCopyCommand")}
            </Btn>
          </div>
        </div>
      )}

      {mcp && (
        <div>
          <div style={{ fontSize: 13, fontWeight: 600 }}>{t("settings.tokenMcpCommandTitle")}</div>
          <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 6 }}>{t("settings.tokenMcpCommandHint")}</div>
          <div style={box}>
            <code className="mono" aria-label={t("settings.tokenMcpCommandLabel")} style={code}>{commandReady ? command : t("common.loading")}</code>
            <Btn variant="ghost" disabled={!commandReady} onClick={() => void copy("command")} style={{ minHeight: 44 }}>
              {copied === "command" ? t("settings.tokenCopied") : t("settings.tokenCopyCommand")}
            </Btn>
          </div>
        </div>
      )}

      <div>
        <Btn variant="ghost" onClick={() => void done()} style={{ minHeight: 44 }}>{t("settings.tokenDone")}</Btn>
      </div>
    </section>
  );
}
