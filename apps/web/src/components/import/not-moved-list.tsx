"use client";

import { useT } from "../../i18n/provider";
import { reasonText } from "../../lib/import";
import { sortNotMoved } from "../../lib/stack-import";
import type { ImportNotMoved } from "../../lib/types";

const KIND_KEY: Record<ImportNotMoved["kind"], string> = {
  stack: "import.stacks.kind.stack",
  environment: "import.stacks.kind.environment",
  container: "import.stacks.kind.container",
  volume: "import.stacks.kind.volume",
  registry: "import.stacks.kind.registry",
};

/** What stays at the source, one row each with its reason. The preview and the final report show this same list. */
export function NotMovedList({ rows }: { rows: readonly ImportNotMoved[] }) {
  const t = useT();
  return (
    <ul data-testid="not-moved" style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column" }}>
      {sortNotMoved(rows).map((r) => (
        <li key={`${r.kind}:${r.serverRef ?? ""}:${r.name}:${r.reasonCode ?? ""}`} style={{ display: "flex", flexWrap: "wrap", gap: "2px 10px", padding: "8px 0", borderBottom: "1px solid var(--c-bd)", fontSize: 13 }}>
          <span style={{ flex: "1 1 180px", minWidth: 0 }}>
            <span className="mono" style={{ overflowWrap: "anywhere" }}>{r.name}</span> <span style={{ color: "var(--c-tx3)", fontSize: 12 }}>{t(KIND_KEY[r.kind])}</span>
          </span>
          <span style={{ flex: "2 1 260px", color: "var(--c-tx2)", overflowWrap: "anywhere" }}>{reasonText(t, r)}</span>
        </li>
      ))}
    </ul>
  );
}
