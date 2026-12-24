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
  /\|\s*base64 -d\s*>/, // a secret (or a payload that may hold one) written to a file: `printf %s '<b64>' | base64 -d > "$sd/token"` or to a literal path
  /\b(?:PGPASSWORD|MYSQL_PWD|REDISCLI_AUTH|RESTIC_PASSWORD|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID)\b/,
  /\bMC_HOST_\w+=/, // object-store credentials in the userinfo of a URL
  /\bhostpubsha256 = "/, // the curl config of an SFTP backup destination: its password or private key
  /(?:^|[\s'"])-e\s+'?[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|PASSPHRASE|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*=/i, // docker run -e SOME_PASSWORD=…
  /\b[A-Z0-9_]*(?:ROOT_PASSWORD|_PASSWORD|_SECRET|_TOKEN)=/, // POSTGRES_PASSWORD=…, MARIADB_ROOT_PASSWORD=…
  /\bdocker swarm join\b|--token\b/, // a swarm join token, a Cloudflare tunnel connector token
  /--passphrase|gpg --batch|\bage\b[^\n]*\s-r\s/,
  /\bdocker login\b/,
  /BEGIN [A-Z ]*PRIVATE KEY/,
];

/**
 * Capabilities whose scripts carry credentials as a rule (swarm join tokens, migration and takeover secrets). `backup`, `database` and `cleanup` are NOT here: they also
 * run the scripts that free a full disk (drop parts, delete objects, stop a database) and those must still run where no temp file can be made; their credential-bearing
 * scripts are marked at the call site or matched by the markers above.
 */
const SENSITIVE_CAPABILITIES: ReadonlySet<string> = new Set(["swarm", "migrate", "coolify_secrets", "coolify_ssh", "coolify_takeover"]);

export function commandCarriesSecrets(command: string): boolean {
  return SECRET_MARKERS.some((re) => re.test(command));
}

/**
 * What a call that does not say is treated as: sensitive when its capability is one that carries credentials as a rule, or when the script has a
 * marker of one. A caller that KNOWS (the deploy, a database provisioning, a join token) says so explicitly and never depends on this; one that
 * knows it is NOT (the updater's refresh, a cleanup) says `sensitive: false`.
 */
export function sensitiveByDefault(command: string, capability: string): boolean {
  return SENSITIVE_CAPABILITIES.has(capability) || commandCarriesSecrets(command);
}
