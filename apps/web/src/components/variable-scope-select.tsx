"use client";

import type { CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import type { VariableScope } from "../lib/types";
import { fieldStyle } from "./form";
import { NativeSelect } from "@/components/native-controls";

/** Chooses where a team's variables apply: the whole team, one project, or one environment of a project. */
export function VariableScopeSelect({ teamId, value, onChange, style }: { teamId: string; value: VariableScope; onChange: (scope: VariableScope) => void; style?: CSSProperties }) {
  const t = useT();
  const { data: all = [] } = useQuery({ queryKey: ["projects"], queryFn: () => api.listProjects() });
  const projects = all.filter((p) => p.teamId === teamId);
  const current = value.environmentId ? `e:${value.environmentId}` : value.projectId ? `p:${value.projectId}` : "";
  const pick = (v: string) => onChange(v.startsWith("e:") ? { environmentId: v.slice(2) } : v.startsWith("p:") ? { projectId: v.slice(2) } : {});
  return (
    <NativeSelect aria-label={t("shared.scope")} value={current} onChange={(e) => pick(e.target.value)} style={{ ...fieldStyle, minHeight: 44, fontSize: 14, ...style }}>
      <option value="">{t("shared.scopeTeam")}</option>
      {projects.map((p) => (
        <optgroup key={p.id} label={p.name}>
          <option value={`p:${p.id}`}>{t("shared.scopeProject", { project: p.name })}</option>
          {p.environments.map((e) => (
            <option key={e.id} value={`e:${e.id}`}>{t("shared.scopeEnvironment", { project: p.name, environment: e.name })}</option>
          ))}
        </optgroup>
      ))}
    </NativeSelect>
  );
}
