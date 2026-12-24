/** What the hub's image scan returns (hub: image-scan/dto.ts). */
export type Severity = "critical" | "high" | "medium" | "low" | "unknown";
export type ImageScanStatus = "ok" | "pending" | "uncovered" | "empty" | "failed";
export const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low", "unknown"];

export type SeverityCounts = Record<Severity, number> & { fixable: number };

export interface ImageFinding {
  id: string;
  severity: Severity;
  score: number | null;
  estimated: boolean;
  pkg: string;
  version: string;
  fixed: string | null;
}

export interface ImageScanRow extends SeverityCounts {
  container: string;
  distro: string;
  release: string;
  status: ImageScanStatus;
  packageCount: number;
  supportEnded: string | null;
  readAt: string;
  matchedAt: string | null;
  findings: ImageFinding[];
}

export interface AppImageScan {
  enabled: boolean;
  canScan: boolean;
  images: ImageScanRow[];
}

export interface ImageScanSummaryRow extends SeverityCounts {
  appId: string;
  name: string;
  serverId: string;
  status: ImageScanStatus;
  images: number;
  supportEnded: boolean;
  readAt: string;
}

export interface ImageScanSummary {
  enabled: boolean;
  apps: ImageScanSummaryRow[];
}

export interface ImageScanSettings {
  enabled: boolean;
  feeds: { id: "Alpine" | "Debian"; records: number; fetchedAt: string | null; error: string | null }[];
}

export const totalOf = (c: SeverityCounts): number => SEVERITIES.reduce((n, s) => n + c[s], 0);

/** The advisory's public page; only a real CVE number becomes a link. */
export function advisoryUrl(id: string): string | null {
  return /^CVE-\d{4}-\d{4,}$/.test(id) ? `https://nvd.nist.gov/vuln/detail/${id}` : null;
}

const DISTRO: Record<string, string> = { debian: "Debian", alpine: "Alpine", ubuntu: "Ubuntu", wolfi: "Wolfi", rocky: "Rocky Linux", almalinux: "AlmaLinux", fedora: "Fedora", rhel: "Red Hat", centos: "CentOS", arch: "Arch Linux", ol: "Oracle Linux", amzn: "Amazon Linux" };
export const distroName = (id: string): string => (Object.prototype.hasOwnProperty.call(DISTRO, id) ? DISTRO[id]! : id); // the id is text of the image
