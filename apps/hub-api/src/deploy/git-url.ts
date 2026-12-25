/**
 * An https git URL with its userinfo taken out: `https://user:secret@host/x` or `https://TOKEN@host/x` becomes `https://host/x` and the secret
 * (the password, else a lone userinfo, as a personal access token is written) comes back separately. A URL that carries a credential is never
 * stored, shown, diffed, audited or handed to git: the secret belongs in the app's encrypted credential field and reaches git through GIT_ASKPASS.
 */
export function stripHttpsUserinfo(gitUrl: string): { url: string; secret: string | null } {
  const m = /^(https:\/\/)([^/@]*)@(.*)$/i.exec(gitUrl ?? "");
  if (!m) return { url: gitUrl ?? "", secret: null };
  const colon = m[2].indexOf(":");
  const secret = colon >= 0 ? m[2].slice(colon + 1) : m[2];
  return { url: `${m[1]}${m[3]}`, secret: secret || null };
}

/** The URL with any https userinfo removed (null stays null): what every reader of a stored URL gets. */
export function cleanGitUrl(gitUrl: string | null | undefined): string | null {
  return gitUrl == null ? null : stripHttpsUserinfo(gitUrl).url;
}

/** An https repository address taken apart. `url` is put together again from the checked parts: it is the form git is given. */
export interface HttpsGitUrl {
  url: string;
  host: string;
  /** `host`, or `host:port` when the port is not the usual one: the server a stored credential belongs to. */
  origin: string;
  path: string;
  secret: string | null;
}

const HTTPS_GIT_RE = /^https:\/\/(?:([^@/]*)@)?([A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_.])?|\[[0-9A-Fa-f:.]+\])(?::([0-9]{1,5}))?(\/+[^/].*)$/i;

/**
 * The one reading of an https repository address, for every place that stores, compares or hands one to git: printable ASCII only, one optional
 * `user:secret@`, a plain host name or an IPv6 literal, an optional port, a path. No query, no fragment, no backslash and no encoded control
 * character: a repository address has none of them. Anything else is null, and the caller stops there.
 */
export function parseHttpsGitUrl(raw: string | null | undefined): HttpsGitUrl | null {
  const s = (raw ?? "").trim();
  if (s.length > 2048 || !/^[\x21-\x7e]+$/.test(s) || /[\\?#]|%[01][0-9a-f]|%7f/i.test(s)) return null;
  const m = HTTPS_GIT_RE.exec(s);
  if (!m) return null;
  const port = m[3] === undefined ? 443 : Number(m[3]);
  if (port < 1 || port > 65535) return null;
  const host = m[2].toLowerCase();
  const origin = port === 443 ? host : `${host}:${port}`;
  const { secret } = stripHttpsUserinfo(s);
  return { url: `https://${origin}${m[4]}`, host, origin, path: m[4], secret };
}

/** Whether two addresses name one repository: the same server and path, whatever the letter case, a trailing slash or `.git`. */
export function sameGitRepo(a: string | null | undefined, b: string | null | undefined): boolean {
  const key = (raw: string | null | undefined): string => {
    const h = parseHttpsGitUrl(raw);
    const s = h ? `https://${h.origin}${h.path}` : (raw ?? "").trim();
    return s.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
  };
  return key(a) === key(b);
}

/**
 * The GIT_ASKPASS program of a clone: it answers only the exact whole prompts git prints for the repository's own server (the user name
 * {@link gitAuthUrl} writes is x-access-token for every kind of token), and exits 1 for any other one. The token is read from the file `token`
 * next to it. The origin comes from {@link parseHttpsGitUrl}, so it cannot carry anything the quoted patterns would read differently.
 */
export function gitAskpass(origin: string): string {
  // newer git writes the `_` of a host name as %5F in its prompt, older git as it is
  const names = [...new Set([origin, origin.replace(/_/g, "%5F")])];
  const any = (prompt: (name: string) => string): string => names.map((n) => `"${prompt(n)}"`).join("|");
  return `#!/bin/sh
case "$1" in
  ${any((n) => `Username for 'https://${n}': `)}) echo x-access-token ;;
  ${any((n) => `Password for 'https://x-access-token@${n}': `)}) cat "$(dirname "$0")/token" ;;
  *) exit 1 ;;
esac
`;
}

/** The address with the `x-access-token` user in it (the token itself stays out). Only for a checked https address; any other is returned as it is. */
export function gitAuthUrl(gitUrl: string): string {
  const u = parseHttpsGitUrl(gitUrl);
  return u ? `https://x-access-token@${u.origin}${u.path}` : gitUrl;
}
