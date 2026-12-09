import { commandCarriesSecrets, sensitiveByDefault } from "./sensitive-command";

describe("commandCarriesSecrets", () => {
  it("sees the ways the hub's scripts carry a secret: git askpass or deploy key, a registry login, a base64-written private file, database and storage credentials", () => {
    for (const c of [
      'GIT_ASKPASS="$sd/askpass" git clone x',
      'GIT_SSH_COMMAND="ssh -i $sd/id" git clone x',
      "printf %s 'abc' | docker --config \"$sd\" login -u u --password-stdin",
      "printf %s 'QUJD' | base64 -d > \"$sd/token\"",
      "PGPASSWORD=x pg_dump db",
      "MYSQL_PWD=x mysqldump db",
      "AWS_SECRET_ACCESS_KEY=x aws s3 cp a b",
      "RESTIC_PASSWORD=x restic backup",
      "docker login ghcr.io -u u",
      "gpg --batch --passphrase x -c file",
    ]) expect([c, commandCarriesSecrets(c)]).toEqual([c, true]);
  });

  it("does not take cleanup and lifecycle scripts for secret-bearing: they must still run on a host with no room for a temp file", () => {
    for (const c of ["docker builder prune -af && docker image prune -f", "rm -rf /etc/tugra/builds/abc", "docker stop web && docker start web", "df -P /var/lib/docker", "journalctl --vacuum-size=100M", "docker system df"]) expect([c, commandCarriesSecrets(c)]).toEqual([c, false]);
  });

  it("also sees the credential carriers the first detector missed: a database password, a swarm join token, MC_HOST_* object-store credentials, a tunnel token, a payload written to a literal path", () => {
    for (const c of [
      "docker run -d -e POSTGRES_PASSWORD=hunter2 postgres:17",
      "docker run -e MARIADB_ROOT_PASSWORD='x y' mariadb",
      "docker run -e 'REDIS_PASSWORD=x' redis",
      "docker swarm join --token SWMTKN-1-abc 10.0.0.1:2377",
      "docker swarm join-token worker -q",
      "cloudflared tunnel --no-autoupdate run --token eyJh",
      "MC_HOST_tdest='https://AK:SK@s3.example.com' mc ls tdest/b",
      "printf %s 'QUJD' | base64 -d > /etc/tugra/apps/web.env",
      "printf %s 'QUJD' | base64 -d > /data/coolify/proxy/acme.json",
    ]) expect([c, commandCarriesSecrets(c)]).toEqual([c, true]);
  });

  it("by default a command is sensitive when its capability carries credentials as a rule (swarm, migrate, takeover) or its script has a marker; backup, database, cleanup and deploy are decided by the script", () => {
    for (const cap of ["swarm", "migrate", "coolify_secrets", "coolify_ssh", "coolify_takeover"]) expect([cap, sensitiveByDefault("true", cap)]).toEqual([cap, true]);
    for (const cap of ["backup", "database", "cleanup", "deploy", "patch", "logs", "files"]) expect([cap, sensitiveByDefault("docker image prune -f", cap)]).toEqual([cap, false]);
    expect(sensitiveByDefault("MC_HOST_x=y mc rm", "backup")).toBe(true);
    // the scripts that free a full disk stay runnable there
    for (const c of ["rm -rf /etc/tugra/builds/x", "docker builder prune -af", "docker volume rm v", "mc rm --recursive tdest/old"]) expect([c, sensitiveByDefault(c, "backup")]).toEqual([c, false]);
  });
});
