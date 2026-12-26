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

export type LibraryKind = "npm" | "pypi";
export interface LibraryFinding extends ImageFinding {
  kind: LibraryKind;
  root: string;
  tool: boolean;
}

/** One library to update, and what that closes. `tool`: it is part of npm or pip themselves, which come with the base image. */
export interface LibraryUpdate {
  kind: LibraryKind;
  pkg: string;
  from: string;
  to: string;
  fixes: number;
  critical: number;
  high: number;
  major: boolean;
  root: string;
  tool: boolean;
}

export interface ImageLibraries extends SeverityCounts {
  status: "ok" | "pending" | "empty" | "failed" | "too_many";
  count: number;
  matchedAt: string | null;
  findings: LibraryFinding[];
  updates: LibraryUpdate[];
}

export interface ImageScanRow extends SeverityCounts {
  container: string;
  distro: string;
  release: string;
  status: ImageScanStatus;
  packageCount: number;
  supportEnded: string | null;
  newerRelease: string | null;
  readAt: string;
  matchedAt: string | null;
  /** The list of published issues it was compared with is days old. */
  listStale: boolean;
  findings: ImageFinding[];
  libraries: ImageLibraries;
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
  listStale: boolean;
  readAt: string;
}

export interface ImageScanSummary {
  enabled: boolean;
  apps: ImageScanSummaryRow[];
}

export interface ImageScanSettings {
  enabled: boolean;
  feeds: { id: "Alpine" | "Debian" | "npm" | "PyPI"; records: number; fetchedAt: string | null; error: string | null }[];
}

export const totalOf = (c: SeverityCounts): number => SEVERITIES.reduce((n, s) => n + c[s], 0);

/** The advisory's public page; only an id of a known form becomes a link. */
export function advisoryUrl(id: string): string | null {
  if (/^CVE-\d{4}-\d{4,}$/.test(id)) return `https://nvd.nist.gov/vuln/detail/${id}`;
  return /^(?:GHSA(?:-[a-z0-9]{4}){3}|(?:PYSEC|MAL)-\d{4}-\d+)$/.test(id) ? `https://osv.dev/vulnerability/${id}` : null;
}

/** A package (version) that was published to do harm: it is removed, not updated. */
export const isMalware = (id: string): boolean => id.startsWith("MAL-");

/** System packages and libraries together. */
export function countsOf(row: ImageScanRow): SeverityCounts {
  const out = { fixable: row.fixable + row.libraries.fixable } as SeverityCounts;
  for (const s of SEVERITIES) out[s] = row[s] + row.libraries[s];
  return out;
}

const DISTRO: Record<string, string> = { debian: "Debian", alpine: "Alpine", ubuntu: "Ubuntu", wolfi: "Wolfi", rocky: "Rocky Linux", almalinux: "AlmaLinux", fedora: "Fedora", rhel: "Red Hat", centos: "CentOS", arch: "Arch Linux", ol: "Oracle Linux", amzn: "Amazon Linux" };
export const distroName = (id: string): string => (Object.prototype.hasOwnProperty.call(DISTRO, id) ? DISTRO[id]! : id); // the id is text of the image
