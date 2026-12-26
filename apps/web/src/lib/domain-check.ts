import type { DiagnosisStatus, DomainDiagnosis } from "./types";

export const domainCheckHref = (appId: string, hostname?: string): string => `/domains/${encodeURIComponent(appId)}${hostname ? `?host=${encodeURIComponent(hostname)}` : ""}`;

export type DomainFix = "copyRecord" | "retryCertificate" | "addCertificate" | "openDomains" | "openApp" | "checkAgain";

/** The one thing to do next: the fix for the first step that failed, else look again. */
export function fixFor(d: DomainDiagnosis): DomainFix {
  const failed = d.steps.find((s) => s.key === d.failedStep);
  if (!failed) return "checkAgain";
  switch (failed.key) {
    case "record":
    case "target":
      return d.records.length ? "copyRecord" : "openDomains";
    case "route":
      if (failed.code === "tunnel_down" || failed.code === "proxy_cannot_connect") return "checkAgain"; // mended on the server
      return failed.code === "locked_to_cloudflare" ? "openDomains" : "openApp";
    case "app":
      return failed.code === "redirect_loop" ? "checkAgain" : "openApp";
    case "certificate":
      if (failed.code === "origin_certificate_needed" || failed.code === "full_strict_mismatch") return d.canRetryCertificate && d.special === "full_strict" ? "retryCertificate" : "addCertificate";
      return d.canRetryCertificate ? "retryCertificate" : "addCertificate";
    default:
      return "checkAgain"; // a closed port is opened outside Tugra: the next step here is to look again
  }
}

/** The first failed step starts open; without one, the first that is not fine. */
export const openAtFirst = (d: DomainDiagnosis): string | null => d.failedStep ?? d.steps.find((s) => s.status === "warning" || s.status === "unknown")?.key ?? null;

export const STATUS_COLOR: Record<DiagnosisStatus, string> = {
  ok: "var(--c-g)",
  info: "var(--c-lapis)",
  warning: "var(--c-am)",
  failed: "var(--c-r)",
  unknown: "var(--c-am)",
  waiting: "var(--c-tx3)",
  skipped: "var(--c-tx3)",
};
