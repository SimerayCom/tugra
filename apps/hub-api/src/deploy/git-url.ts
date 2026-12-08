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
