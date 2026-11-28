import type { CampaignStartRefusalView } from "@tugra/shared";
/** The stable code of a start refusal (a Nest exception's message is the code); anything else is `start-failed`. Never the free text. */
export function refusalCode(e: unknown): string {
  const r = e && typeof e === "object" && "getResponse" in e && typeof (e as { getResponse: unknown }).getResponse === "function" ? (e as { getResponse: () => unknown }).getResponse() : null;
  const msg = r && typeof r === "object" && typeof (r as { message?: unknown }).message === "string" ? (r as { message: string }).message : e instanceof Error ? e.message : "";
  return /^[a-z][a-z0-9-]{1,60}$/.test(msg) ? msg : "start-failed";
}

/** A stored refusal, or null. */
export function refusalOf(v: unknown): CampaignStartRefusalView | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Partial<CampaignStartRefusalView>;
  return typeof r.runId === "string" && typeof r.code === "string" && typeof r.at === "string" && typeof r.attempts === "number" ? (r as CampaignStartRefusalView) : null;
}
