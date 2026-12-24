import { z } from "zod";

export const SeveritySchema = z.enum(["critical", "high", "medium", "low", "unknown"]);
/** `pending`: read, and waiting for the advisories of its release. `uncovered` / `empty` / `failed`: not judged, which is not "clean". */
export const ScanStatusSchema = z.enum(["ok", "pending", "uncovered", "empty", "failed"]);
export type ScanStatus = z.infer<typeof ScanStatusSchema>;

const counts = {
  critical: z.number().int(),
  high: z.number().int(),
  medium: z.number().int(),
  low: z.number().int(),
  unknown: z.number().int(),
  fixable: z.number().int(),
};

export const ImageFindingSchema = z.object({
  id: z.string(),
  severity: SeveritySchema,
  score: z.number().nullable(),
  /** The level was worked out from a CVSS v4 vector, without a published score. */
  estimated: z.boolean(),
  pkg: z.string(),
  version: z.string(),
  fixed: z.string().nullable(),
});

export const ImageScanRowSchema = z.object({
  container: z.string(),
  distro: z.string(),
  release: z.string(),
  status: ScanStatusSchema,
  packageCount: z.number().int(),
  ...counts,
  /** The day the image's distribution release stopped getting security updates; null while it gets them. */
  supportEnded: z.string().nullable(),
  readAt: z.string(),
  matchedAt: z.string().nullable(),
  findings: z.array(ImageFindingSchema),
});

export const AppImageScanSchema = z.object({
  enabled: z.boolean(),
  /** May the caller ask for a new scan. */
  canScan: z.boolean(),
  images: z.array(ImageScanRowSchema),
});
export type AppImageScanView = z.infer<typeof AppImageScanSchema>;

/** One line per app: the sum over its containers. */
export const ImageScanSummaryRowSchema = z.object({
  appId: z.string(),
  name: z.string(),
  serverId: z.string(),
  /** The worst state among its containers: a number next to "uncovered" or "failed" is not the whole picture. */
  status: ScanStatusSchema,
  images: z.number().int(),
  ...counts,
  supportEnded: z.boolean(),
  readAt: z.string(),
});
export const ImageScanSummarySchema = z.object({ enabled: z.boolean(), apps: z.array(ImageScanSummaryRowSchema) });
export type ImageScanSummaryView = z.infer<typeof ImageScanSummarySchema>;

export const ImageScanSettingsSchema = z.object({
  enabled: z.boolean(),
  feeds: z.array(
    z.object({
      id: z.enum(["Alpine", "Debian"]),
      records: z.number().int(),
      fetchedAt: z.string().nullable(),
      error: z.string().nullable(),
    }),
  ),
});
export type ImageScanSettingsView = z.infer<typeof ImageScanSettingsSchema>;

export const UpdateImageScanSettingsSchema = z.object({ enabled: z.boolean() }).strict();
export type UpdateImageScanSettingsInput = z.infer<typeof UpdateImageScanSettingsSchema>;
