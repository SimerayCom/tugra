import { z } from "zod";

/**
 * What an AI analysis of a deployment sends out of the hub, shown before it is sent. The preview is worked out on every request and never
 * stored; `digest` stands for the exact request (where it goes, the model, the text around the log and the log), so an analysis is only
 * sent when it is still the one that was looked at.
 */
export const AnalysisPreviewSchema = z.object({
  /** The service outside that gets the text. */
  provider: z.string(),
  model: z.string(),
  /** The part of the log that is sent, secret values hidden. */
  text: z.string(),
  /** The log is longer: `text` is its end. */
  cut: z.boolean(),
  digest: z.string(),
});
export type AnalysisPreview = z.infer<typeof AnalysisPreviewSchema>;

/** The digest is optional only in the contract, which had no body before: without one nothing was looked at, so the answer is the 409 below. */
export const AnalyzeDeploymentSchema = z.object({
  /** `digest` of GET …/analysis-preview. */
  digest: z.string().regex(/^[0-9a-f]{64}$/, "must be the digest of the analysis preview").optional(),
});
export type AnalyzeDeploymentInput = z.infer<typeof AnalyzeDeploymentSchema>;

/** The code of the 409 for a request that nobody looked at, or that is no longer the one that was looked at. */
export const ANALYSIS_PREVIEW_CHANGED = "analysis_preview_changed";
