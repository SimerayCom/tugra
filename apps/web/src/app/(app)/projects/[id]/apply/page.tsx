"use client";

import { useParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useT } from "../../../../../i18n/provider";
import { ErrorState } from "../../../../../components/error-state";
import { PageHeader } from "../../../../../components/page-header";
import { ProjectFile } from "../../../../../components/project-file";
import { EmptyState, Spinner } from "../../../../../components/ui";
import { api } from "../../../../../lib/api";

export default function ProjectFilePage() {
  const t = useT();
  const id = String(useParams().id);
  const { data: project, isError, refetch } = useQuery({ queryKey: ["project", id], queryFn: () => api.getProject(id) });
  if (isError && !project) return <div style={{ padding: "var(--page-pad)" }}><ErrorState onRetry={() => refetch()} /></div>;
  if (!project) return <div style={{ padding: "var(--page-pad)" }}><Spinner /></div>;
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 900 }}>
      <PageHeader breadcrumb={[{ label: t("projects.title"), href: "/projects" }, { label: project.name, href: `/projects/${id}` }, { label: t("projectFile.title") }]} title={t("projectFile.title")}>
        <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)" }}>{t("projectFile.subtitle")}</p>
      </PageHeader>
      {project.canExport ? <ProjectFile projectId={id} teamId={project.teamId} /> : <EmptyState>{t("projectFile.noAccess")}</EmptyState>}
    </div>
  );
}
