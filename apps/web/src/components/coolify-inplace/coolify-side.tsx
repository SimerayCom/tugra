"use client";

import type { TakeoverCoolifySideView, TakeoverStatus } from "@tugra/shared";
import { useT } from "../../i18n/provider";
import { boxWhyKey } from "../../lib/migration-run";

/** The statuses in which Tugra's switch has given everything back: a setting still listed as switched off has to be turned back on in Coolify. */
const BACK: ReadonlySet<TakeoverStatus> = new Set<TakeoverStatus>(["GIVEN_BACK"]);

/** One line of a box finding, said with the server's own names (the hub sends a fixed reason and a name, never a value). */
function boxLine(t: ReturnType<typeof useT>, b: { name: string; reason: string }): string {
  return t(boxWhyKey(b.reason, b.name), { name: b.name || "-" });
}

/**
 * What the takeover did on Coolify's side so Coolify never starts a second copy of a moved app, in plain words: the guard on the server, the
 * settings switched off in Coolify (and what stays on, to turn off there), the containers Coolify started again that the guard stopped, the volumes
 * kept in use, and what blocks the switch. Shown on the run page and the takeover page. Nothing here is a code.
 */
export function CoolifySide({ side, status }: { side: TakeoverCoolifySideView | undefined; status: TakeoverStatus }) {
  const t = useT();
  if (!side) return null;
  const switched = status === "SWAPPING" || status === "SWAPPED" || status === "VERIFIED" || status === "GIVING_BACK" || status === "FAILED" || status === "GIVEN_BACK";
  const hasAny = side.blockers.length > 0 || side.warnings.length > 0 || switched || side.pinned > 0 || (side.imagesPinned ?? 0) > 0;
  if (!hasAny) return null;
  const small = { margin: 0, fontSize: 12, lineHeight: 1.5 } as const;
  const list = { margin: "2px 0 0", paddingLeft: 18, fontSize: 12, lineHeight: 1.5 } as const;
  return (
    <section data-testid="coolify-side" aria-label={t("coolifyInPlace.side.title")} style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
      <h3 style={{ margin: 0, fontSize: 13, fontWeight: 700 }}>{t("coolifyInPlace.side.title")}</h3>
      {side.blockers.length > 0 && (
        <div role="alert" data-testid="coolify-side-blockers">
          <p style={{ ...small, color: "var(--c-r)", fontWeight: 600 }}>{t("coolifyInPlace.side.blockers")}</p>
          <ul style={{ ...list, color: "var(--c-r)" }}>
            {side.blockers.map((b) => (
              <li key={`${b.reason}:${b.name}`} style={{ overflowWrap: "anywhere" }}>
                {boxLine(t, b)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {switched && <p style={{ ...small, color: side.guard === "failed" ? "var(--c-r)" : "var(--c-tx2)" }}>{t(`coolifyInPlace.side.guard.${side.guard}`)}</p>}
      {switched && side.api !== "none" && (
        <div data-testid="coolify-side-api">
          {(side.api === "no_token" || side.api === "refused" || side.switchedOff.length > 0) && <p style={{ ...small, color: side.api === "no_token" || side.api === "refused" ? "var(--c-am)" : "var(--c-tx2)" }}>{t(`coolifyInPlace.side.api.${side.api}`)}</p>}
          {side.switchedOff.length > 0 && (
            <>
              {BACK.has(status) && <p style={{ ...small, color: "var(--c-am)" }}>{t("coolifyInPlace.side.stillOff")}</p>}
              <ul style={list}>
                {side.switchedOff.map((c, n) => (
                  <li key={`off:${n}`} style={{ overflowWrap: "anywhere" }}>
                    {t(`coolifyInPlace.side.what.${c.what}`)}: {c.name}
                  </li>
                ))}
              </ul>
            </>
          )}
          {side.notSwitched.length > 0 && (
            <>
              <p style={{ ...small, color: "var(--c-am)" }}>{t("coolifyInPlace.side.notSwitched")}</p>
              <ul style={{ ...list, color: "var(--c-am)" }}>
                {side.notSwitched.map((c, n) => (
                  <li key={`on:${n}`} style={{ overflowWrap: "anywhere" }}>
                    {t(`coolifyInPlace.side.what.${c.what}`)}: {c.name}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {side.blockedStarts.length > 0 && (
        <div role="alert">
          <p style={{ ...small, color: "var(--c-r)" }}>{t("coolifyInPlace.side.blocked")}</p>
          <ul style={{ ...list, color: "var(--c-r)" }}>
            {side.blockedStarts.map((h) => (
              <li key={`${h.at}:${h.name}`} className="mono" style={{ overflowWrap: "anywhere" }}>
                {h.name}
              </li>
            ))}
          </ul>
        </div>
      )}
      {side.holder && <p role="alert" style={{ ...small, color: "var(--c-r)", overflowWrap: "anywhere" }}>{t("coolifyInPlace.side.holder", { name: side.holder })}</p>}
      {(side.gone ?? []).map((name) => (
        <p key={`gone:${name}`} role="alert" data-testid="coolify-side-gone" style={{ ...small, color: "var(--c-r)", overflowWrap: "anywhere" }}>
          {t("coolifyInPlace.side.gone", { name })}
        </p>
      ))}
      {side.pinned > 0 && <p style={{ ...small, color: "var(--c-tx2)" }}>{t("coolifyInPlace.side.pinned", { count: side.pinned })}</p>}
      {(side.imagesPinned ?? 0) > 0 && <p style={{ ...small, color: "var(--c-tx2)" }}>{t("coolifyInPlace.side.imagesPinned", { count: side.imagesPinned ?? 0 })}</p>}
      {side.warnings.length > 0 && (
        <div>
          <p style={{ ...small, color: "var(--c-tx3)" }}>{t("coolifyInPlace.side.warnings")}</p>
          <ul style={{ ...list, color: "var(--c-tx3)" }}>
            {side.warnings.map((w) => (
              <li key={`${w.reason}:${w.name}`} style={{ overflowWrap: "anywhere" }}>
                {boxLine(t, w)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
