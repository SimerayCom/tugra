"use client";

import { Copy } from "lucide-react";
import { useT } from "../i18n/provider";
import { copyText } from "../lib/clipboard";
import { useToast } from "./toast";

/** Shortens a long value in the middle, keeping its start and its end: an image reference keeps its registry/name and the last
 *  characters of its digest (`ghcr.io/willnorris/imageproxy:latest@sha256:c56d…f9bc305`). Short values come back unchanged. */
export function middleTruncate(value: string, max = 48): string {
  if (value.length <= max) return value;
  const at = value.indexOf("@sha256:");
  if (at > 0) {
    const head = value.slice(0, at + "@sha256:".length + 4);
    const tail = value.slice(-7);
    if (head.length + 1 + tail.length < value.length) return `${head}…${tail}`;
  }
  const keepEnd = Math.max(6, Math.floor(max / 3));
  return `${value.slice(0, max - keepEnd - 1)}…${value.slice(-keepEnd)}`;
}

/** A long one-line value (image reference, URL, path) that must never push its neighbours: shortened in the middle, the full value
 *  in the tooltip, and a copy button beside it. The wrapper can shrink (min-width 0) so a grid or flex cell keeps its width. */
export function TruncatedValue({ value, max, className }: { value: string; max?: number; className?: string }) {
  const t = useT();
  const toast = useToast();
  const shown = middleTruncate(value, max);
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0, maxWidth: "100%" }}>
      <span className={className} title={value} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {shown}
      </span>
      <button
        type="button"
        className="tg-hint"
        aria-label={t("common.copyValue")}
        data-tip={t("common.copyValue")}
        onClick={async () => {
          const ok = await copyText(value);
          toast(ok ? t("common.copied") : t("common.copyFailed"), ok ? "success" : "error");
        }}
        style={{ flex: "none", display: "inline-flex", padding: 2, border: 0, background: "transparent", color: "var(--c-tx3)", cursor: "pointer", borderRadius: 4, position: "relative" }}
      >
        <Copy size={13} aria-hidden />
      </button>
    </span>
  );
}
