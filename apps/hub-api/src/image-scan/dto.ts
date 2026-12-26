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

export const LibraryKindSchema = z.enum(["npm", "pypi"]);

export const LibraryUpdateSchema = z.object({
  kind: LibraryKindSchema,
  pkg: z.string(),
  from: z.string(),
  /** A version in which every fixed issue of `from` is fixed, and which has no other issue with a known fix. */
  to: z.string(),
  fixes: z.number().int(),
  critical: z.number().int(),
  high: z.number().int(),
  major: z.boolean(),
  root: z.string(),
  /** Belongs to npm, corepack or pip themselves: a newer base image brings it, not the app's own dependencies. */
  tool: z.boolean(),
});

/** The npm and Python packages of the image, judged on their own. */
export const ImageLibrariesSchema = z.object({
  /** `too_many`: more packages than one answer of the server holds, so none of them was judged. */
  status: z.enum(["ok", "pending", "empty", "failed", "too_many"]),
  count: z.number().int(),
  ...counts,
  /** The day of the list these packages were compared with. */
  matchedAt: z.string().nullable(),
  findings: z.array(ImageFindingSchema.extend({ kind: LibraryKindSchema, root: z.string(), tool: z.boolean() })),
  updates: z.array(LibraryUpdateSchema),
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
  /** The newest release of the same distribution when the image is on an older one. */
  newerRelease: z.string().nullable(),
  readAt: z.string(),
  matchedAt: z.string().nullable(),
  /** A list it was compared with is older than three days: no issue in it is not the same as no issue. */
  listStale: z.boolean(),
  findings: z.array(ImageFindingSchema),
  libraries: ImageLibrariesSchema,
});

export const AppImageScanSchema = z.object({
  enabled: z.boolean(),
  /** May the caller ask for a new scan. */
  canScan: z.boolean(),
  images: z.array(ImageScanRowSchema),
});
export type AppImageScanView = z.infer<typeof AppImageScanSchema>;

/** One line per app: the sum over its containers, system packages and libraries together. */
export const ImageScanSummaryRowSchema = z.object({
  appId: z.string(),
  name: z.string(),
  serverId: z.string(),
  /** The worst state among its containers: a number next to "uncovered" or "failed" is not the whole picture. */
  status: ScanStatusSchema,
  images: z.number().int(),
  ...counts,
  supportEnded: z.boolean(),
  listStale: z.boolean(),
  readAt: z.string(),
});
export const ImageScanSummarySchema = z.object({ enabled: z.boolean(), apps: z.array(ImageScanSummaryRowSchema) });
export type ImageScanSummaryView = z.infer<typeof ImageScanSummarySchema>;

export const ImageScanSettingsSchema = z.object({
  enabled: z.boolean(),
  feeds: z.array(
    z.object({
      id: z.enum(["Alpine", "Debian", "npm", "PyPI"]),
      records: z.number().int(),
      fetchedAt: z.string().nullable(),
      error: z.string().nullable(),
    }),
  ),
});
export type ImageScanSettingsView = z.infer<typeof ImageScanSettingsSchema>;

export const UpdateImageScanSettingsSchema = z.object({ enabled: z.boolean() }).strict();
export type UpdateImageScanSettingsInput = z.infer<typeof UpdateImageScanSettingsSchema>;
