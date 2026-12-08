/**
 * Does a command script carry secrets, so an agent that cannot create its private script file must refuse it instead of putting it on a shell
 * command line? The callers that KNOW (a deploy with the app's environment and tokens, a git probe, a build) say so explicitly with
 * `SendCommandOptions.sensitive`; this is the default for every other call, and it errs towards "sensitive": a git askpass or deploy key, a
 * registry or database login by stdin or environment, the base64-piped secret files the deploy scripts write, an object-store or backup
 * credential. Cleanup and lifecycle scripts (docker prune, rm, stop, start) match none of it, so they still run on a host with no room for a
 * temp file, which is exactly when they are needed.
 */
const SECRET_MARKERS: readonly RegExp[] = [
  /GIT_ASKPASS|GIT_SSH_COMMAND|--password-stdin/,
  /\|\s*base64 -d\s*>\s*"?\$/, // a secret written to a private file: `printf %s '<b64>' | base64 -d > "$sd/token"`
  /\b(?:PGPASSWORD|MYSQL_PWD|REDISCLI_AUTH|RESTIC_PASSWORD|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID)\b/,
  /--passphrase|gpg --batch|\bage\b[^\n]*\s-r\s/,
  /\bdocker login\b/,
];

export function commandCarriesSecrets(command: string): boolean {
  return SECRET_MARKERS.some((re) => re.test(command));
}
