"use client";

import { AlertTriangle } from "lucide-react";
import { useT } from "../i18n/provider";
import { Btn } from "./ui";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/shadcn/empty";

/**
 * Shown in place of a list/detail when its query fails — so a failed fetch reads
 * as an error (with retry), not as a misleading empty state or an endless spinner.
 * Mirrors EmptyState's layout. `title` says what could not be read; what the hub answered (`error`) stays closed under it.
 */
export function ErrorState({ onRetry, title, error }: { onRetry?: () => void; title?: string; error?: unknown }) {
  const t = useT();
  return (
    <Empty className="px-6 py-10">
      <EmptyHeader>
        <EmptyMedia variant="icon" className="bg-destructive/10 text-destructive">
          <AlertTriangle aria-hidden />
        </EmptyMedia>
        <EmptyTitle>{title ?? t("errors.errorTitle")}</EmptyTitle>
        {!title && <EmptyDescription>{t("errors.errorDesc")}</EmptyDescription>}
      </EmptyHeader>
      {onRetry && (
        <EmptyContent>
          <Btn variant="ghost" onClick={onRetry}>{t("errors.retry")}</Btn>
        </EmptyContent>
      )}
      {error instanceof Error && error.message && (
        <details className="text-xs text-muted-foreground">
          <summary className="min-h-6 cursor-pointer">{t("screenStates.details")}</summary>
          <p className="mono m-0 mt-1.5 wrap-anywhere">{error.message}</p>
        </details>
      )}
    </Empty>
  );
}
