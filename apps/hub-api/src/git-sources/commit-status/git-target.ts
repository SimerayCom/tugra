import { parseHttpsGitUrl } from "../../deploy/git-url";

/** Where a report about an app goes, or why it cannot go anywhere. */
export type GitReportKind = "github" | "gitlab" | "gitea";
export type NoTarget = "not_git" | "no_credential" | "choose_provider";

export interface TargetInput {
  gitUrl: string | null;
  /** The provider of the linked git source; null without one. */
  sourceProvider: string | null;
  /** The base address of a linked Gitea or Forgejo source. */
  sourceApiUrl: string | null;
  /** The app has an access token of its own for the repository. */
  hasToken: boolean;
  /** What the user says a self-hosted server is. */
  chosen: string | null;
}

export type GitTarget =
  | { kind: "github"; via: "source" | "token"; owner: string; repo: string }
  | { kind: "gitea"; via: "source" | "token"; baseUrl: string; owner: string; repo: string }
  | { kind: "gitlab"; via: "token"; baseUrl: string; project: string };

const GITHUB = /^(?:https?:\/\/(?:[^/@]*@)?|ssh:\/\/(?:[^/@]*@)?|[^/\s@]+@)github\.com[/:]+([^/]+)\/([^/]+?)(?:\.git)?\/*$/i;

/** The names in the path of a repository address; null when one of them could mean something else in an API path. */
function names(path: string): string[] | null {
  const parts = path.replace(/\/+$/, "").replace(/\.git$/i, "").split("/").filter(Boolean);
  const safe = parts.every((p) => /^[A-Za-z0-9_.-]+$/.test(p) && p !== "." && p !== "..");
  return parts.length >= 2 && safe ? parts : null;
}

/**
 * Pure: which API a repository address leads to. A credential only ever goes to the server the repository is cloned from (`baseUrl` is that
 * server), so choosing the wrong kind of server cannot send a token anywhere else.
 */
export function gitTarget(i: TargetInput): GitTarget | NoTarget {
  const url = i.gitUrl?.trim() ?? "";
  if (!url) return "not_git";
  const gh = GITHUB.exec(url);
  if (i.sourceProvider === "github") return gh ? { kind: "github", via: "source", owner: gh[1], repo: gh[2] } : "no_credential";
  const https = parseHttpsGitUrl(url);
  const parts = https && names(https.path);
  if (i.sourceProvider !== null) {
    if (!https || !parts || !i.sourceApiUrl || new URL(i.sourceApiUrl).host.toLowerCase() !== https.origin) return "no_credential";
    const [owner, repo] = parts.slice(-2);
    return { kind: "gitea", via: "source", baseUrl: i.sourceApiUrl, owner, repo };
  }
  if (!i.hasToken || !https || !parts) return "no_credential"; // a deploy key only clones
  if (https.origin === "github.com") return gh ? { kind: "github", via: "token", owner: gh[1], repo: gh[2] } : "no_credential";
  const kind = https.origin === "gitlab.com" ? "gitlab" : https.origin === "codeberg.org" ? "gitea" : i.chosen;
  if (kind === "gitlab") return { kind, via: "token", baseUrl: `https://${https.origin}`, project: parts.join("/") };
  if (kind === "gitea") {
    const [owner, repo] = parts.slice(-2);
    const below = parts.slice(0, -2).join("/"); // an installation under a path of the server
    return { kind, via: "token", baseUrl: `https://${https.origin}${below ? `/${below}` : ""}`, owner, repo };
  }
  return "choose_provider";
}
