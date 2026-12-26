"use client";

import { useT } from "../../i18n/provider";
import type { Step } from "../../lib/update-review";
import { CopyBox } from "../status-parts";

/** Numbered steps to run on the hub's server, each command in its own copy box. */
export function CommandSteps({ steps, label }: { steps: Step[]; label: string }) {
  const t = useT();
  return (
    <ol aria-label={label} style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 14 }}>
      {steps.map((s, i) => {
        const title = `${i + 1}. ${t(`instanceUpdate.cmd.${s.key}`)}`;
        return <li key={s.key}>{s.command ? <CopyBox label={title} value={s.command} /> : <span style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)" }}>{title}</span>}</li>;
      })}
    </ol>
  );
}
