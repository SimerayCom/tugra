import type { ReportState } from "./git-reporter";
import { STATUS_PREFIX } from "./git-reporter";

/** The words of a commit status and of the comment on a pull request. Both are read outside the panel, often by everybody, so nothing but the
 *  app's name, its state, its address and a link goes in: no log line, no error text, no variable. */

export function reportState(status: string): ReportState {
  if (status === "SUCCESS") return "success";
  if (status === "FAILED") return "failure";
  if (status === "CANCELLED") return "cancelled";
  return "pending";
}

export function describe(status: string): string {
  switch (status) {
    case "SUCCESS":
      return "Deployed";
    case "FAILED":
      return "Deployment failed";
    case "CANCELLED":
      return "Deployment cancelled";
    case "QUEUED":
      return "Waiting to deploy";
    default:
      return "Deploying";
  }
}

// eslint-disable-next-line no-control-regex
const plain = (s: string): string => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();

/** `tugra/production/shop`: two apps built from one commit (staging and production, say) must not overwrite each other's status. */
export function statusContext(appName: string, place: string | null): string {
  return `${STATUS_PREFIX}${place ? `${plain(place).slice(0, 60)}/` : ""}${plain(appName).slice(0, 100)}`;
}

/** A name inside backticks: no mention, link, table cell or tag can come out of it. */
const code = (s: string): string => `\`${plain(s).replace(/[`|]/g, "'").slice(0, 100) || "app"}\``;

/** An http(s) address of a host and nothing more; anything else is left out. */
function address(raw: string | null): string | null {
  try {
    const u = new URL(raw ?? "");
    return /^https?:$/.test(u.protocol) && !u.username && !u.password && !/[\s|<>()]/.test(u.href) ? u.href : null;
  } catch {
    return null;
  }
}

export const commentMark = (id: string): string => `<!-- tugra-preview:${id} -->`;

export interface CommentInput {
  id: string;
  appName: string;
  /** Null: the preview is gone. */
  status: string | null;
  sha: string | null;
  url: string | null;
  panelUrl: string | null;
}

export function commentBody(c: CommentInput): string {
  const words: Record<string, string> = { SUCCESS: "Ready", FAILED: "Failed", CANCELLED: "Cancelled", QUEUED: "Waiting", RUNNING: "Deploying" };
  const rows: [string, string][] = [["Status", c.status === null ? "Removed" : (words[c.status] ?? "Deploying")]];
  const url = c.status === null ? null : address(c.url);
  if (url) rows.push(["Address", `<${url}>`]);
  if (c.sha && /^[0-9a-f]{7,64}$/i.test(c.sha)) rows.push(["Commit", code(c.sha.slice(0, 7))]);
  const panel = c.status === null ? null : address(c.panelUrl);
  if (panel) rows.push(["Deployment", `[Open in Tugra](${panel})`]);
  return [commentMark(c.id), `**Preview of ${code(c.appName)}**`, "", "| | |", "| --- | --- |", ...rows.map(([k, v]) => `| ${k} | ${v} |`)].join("\n");
}

/** The panel's address for links in public places; null for one that only works on the hub's own machine. */
export function panelBase(configured: string | null | undefined): string | null {
  const url = address(configured ?? null);
  if (!url) return null;
  const host = new URL(url).hostname;
  return host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || host === "[::1]" ? null : url.replace(/\/+$/, "");
}
