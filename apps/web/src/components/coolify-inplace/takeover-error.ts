import { ApiError } from "../../lib/api";
import type { useT } from "../../i18n/provider";

type T = ReturnType<typeof useT>;

/** A localized line for a failed call: the hub's stable code when the web knows it, else a generic one. Never the response text. */
export function takeoverErrorText(t: T, e: unknown): string {
  if (e instanceof ApiError) {
    const keys = [e.code, e.message].filter((x): x is string => !!x).map((c) => `coolifyInPlace.error.${c.replaceAll("-", "_")}`);
    for (const k of keys) {
      const text = t(k);
      if (text !== k) return text;
    }
    if (e.status === 403) return t("coolifyInPlace.error.forbidden");
  }
  return t("coolifyInPlace.error.generic");
}
