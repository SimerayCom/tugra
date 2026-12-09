"use client";

import { useT } from "../i18n/provider";
import type { ProjectMoveDbPort, ProjectMoveDbPortChoice } from "../lib/api";
import { Select } from "./form";

const li: React.CSSProperties = { borderTop: "1px solid var(--c-bd)", padding: "10px 0", display: "grid", gap: 6, minWidth: 0, fontSize: 13 };
const dim: React.CSSProperties = { fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere" };

/** The select's value for a choice, and back. `""` is "not chosen yet". */
export const portChoiceValue = (c: ProjectMoveDbPortChoice | undefined): string => (!c || c.mode === "keep" ? "" : c.mode === "internal" ? "internal" : `port:${c.port}`);
export const portChoiceOf = (v: string): ProjectMoveDbPortChoice | undefined => (v === "internal" ? { mode: "internal" } : v.startsWith("port:") ? { mode: "port", port: Number(v.slice(5)) } : undefined);

/**
 * A database that publishes a host port keeps it on the new server unless that port is taken there. For one that is taken the owner picks
 * what happens (another free port, or no published port at all); the move does not start until then, and the hub never decides it. A port
 * that stays as it is needs nothing here (the preview's notes say so).
 */
export function ProjectMoveDbPorts({ ports, choices, busy, onChange }: { ports: ProjectMoveDbPort[]; choices: Record<string, ProjectMoveDbPortChoice | undefined>; busy: boolean; onChange: (databaseId: string, choice: ProjectMoveDbPortChoice | undefined) => void }) {
  const t = useT();
  const taken = ports.filter((p) => p.conflict);
  if (taken.length === 0) return null;
  return (
    <div data-testid="project-move-db-ports" style={{ marginTop: 10 }}>
      <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--c-tx2)" }}>{t("projectMove.ports.title")}</div>
      <ul style={{ listStyle: "none", margin: "4px 0 0", padding: 0 }}>
        {taken.map((p) => (
          <li key={p.databaseId} style={li}>
            <span>
              <strong>{p.name}</strong> {t("projectMove.ports.taken", { port: p.port })}
            </span>
            <Select
              value={portChoiceValue(choices[p.databaseId])}
              disabled={busy}
              onChange={(v) => onChange(p.databaseId, portChoiceOf(v))}
              ariaLabel={t("projectMove.ports.choose", { name: p.name })}
              placeholder={t("projectMove.ports.pick")}
              options={[
                ...(p.suggestedPort !== null ? [{ value: `port:${p.suggestedPort}`, label: t("projectMove.ports.useOther", { port: p.suggestedPort }) }] : []),
                { value: "internal", label: t("projectMove.ports.internal") },
              ]}
            />
            <span style={dim}>{t("projectMove.ports.hint")}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
