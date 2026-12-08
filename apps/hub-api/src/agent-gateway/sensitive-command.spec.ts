import { commandCarriesSecrets } from "./sensitive-command";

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
});
