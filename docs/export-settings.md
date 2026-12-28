# Export and apply the settings of a project

*Export settings* on the page of a project makes one file, `tugra.yaml`, with the settings of all its environments, apps and databases. Keep it in git to see what changed, compare two environments, or [apply it](#apply-a-file) to bring a project to what it says.

It is no backup: it holds no data and no secret values. For those, see [backups of the hub](disaster-recovery.md) and the backups of each database.

## Make one

- **Panel:** open the project and choose *Export settings*.
- **CLI:** `tugra projects export <project id> -o tugra.yaml`
- **API:** `GET /api/v1/projects/<project id>/export`, which answers `{ "fileName", "yaml" }`. A token needs the scope `read:secrets`, because the file holds the texts you wrote for your apps, such as a Dockerfile or labels.

You need to have access to the project, and the rights to configure apps and to manage databases in its team. Each export is in the audit log.

## Secrets

- Variables, build arguments and build secrets stand there by name, without a value.
- Under `secrets` each app and database lists what else has to be entered again: `gitToken`, `gitDeployKey`, `registryLogin`, `certificate`, `configFile`, `password`.
- In texts you wrote yourself, such as a compose file, a command or a label, every secret that Tugra keeps for the project, for the variables of the team and for the registries, git sources and other services its apps use becomes `<hidden>`. So do logins in addresses, private keys, password hashes and everything assigned to a name like `password` or `api_key`. A setting that only has such a name, for example `key:`, can become `<hidden>` too.

**Read the file before you share it.** A secret typed into a text without any sign that it is one cannot be recognized, and neither can a password that is only a word like `postgres` or `root`, or a value that comes from an external secret store. The file also names your servers, domains and repositories.

## What is not in it

- Data: volumes, databases, backups, logs and earlier deployments.
- Previews, and databases that a restore test made.
- Addresses that Tugra generated. The app gets a new one.
- Webhook addresses and their secrets. Each app gets its own.
- What belongs to the team and not to the project: servers, git sources, registries, backup destinations, secret stores, shared team variables, monitors, status pages, notification channels and DNS records. The file only gives the names of those an app uses.
- Pictures, project tokens and who may open the project.

Under `notIncluded` an app or a database lists what it has and the file does not describe, for example `logDrains` or `objectBackups`. The project does the same for its own `testProfiles`. A setting that points to something that was deleted stands there too.

## Apply a file

*Apply a settings file* on the page of a project compares a file with the project and shows every difference. Only after you confirm them are they written. The file can come from this project, from another one, or from another installation of Tugra.

- **Panel:** open the project and choose *Apply a settings file*.
- **CLI:** `tugra projects apply <project id> tugra.yaml` shows the differences and asks. `--plan` only shows them, for a check in CI: exit code 2 means that something of the file is not so here. What is only in the project does not count.
- **API:** `POST /api/v1/project-file/plan` with `{ "projectId", "file" }`, then `POST /api/v1/project-file/apply` with the same body and the `fingerprint` of the plan. A token needs the scopes `write` and `read:secrets` for the first, `deploy` as well for the second, and `delete` when it deletes something.

What happens and what does not:

- **What the file does not name stays as it is.** That goes for a setting, an app and a database. A setting that stands there as `null` is cleared.
- **Nothing is deleted on its own.** Apps, databases and scheduled tasks that are only in the project are listed. You choose the ones to delete, one by one, and the data in their volumes is kept on the server even then. When something before it failed or could not be made, nothing is deleted.
- **Nothing is deployed.** The settings take effect with the next deployment of each app and the next start of each database. A deployment that already waits for an approval or a test result may go on when the file loosens that rule, as it does on the page of the app.
- Apps and databases are found by their name within an environment of the same name. An app with a new name is a new app.
- When the project changes between the comparison and your confirmation, nothing is written and you compare again. When a setting is refused, the others are still written and the answer says which one and why. Applying the same file again goes on with what is missing; when nothing is, there is nothing left to write.
- A new app or database goes to the server the file names. When the team has none of that name, you choose one.

You enter these by hand, and the comparison names them: the values of variables and other secrets, and everything a text of the file has as `<hidden>`. A text with `<hidden>` in it is not written.

Some differences are only shown, because a file does not change them: the server, cluster, engine, version and kind of something that exists already, the host port and replicas of an app, the database behind an existing link, description and color of the project, tunnels, append-only backups, point-in-time recovery, and variables that come from an external secret store. The same goes for two changes that would drop something no file can bring back: the address of an app with an uploaded certificate, and the change from a Dockerfile to another build type while the app has build secrets or a Dockerfile written in the panel. Change those on their pages.

An app with a domain of its own keeps it until the file says `host: null`, also when `expose` names another way to reach it.

You need the same rights as for the export, and each write needs the right it always needs.

## The format

```yaml
version: 1
project:
  name: shop
variables:
  - name: SENTRY_DSN
environments:
  - name: production
    default: true
    apps:
      - name: web
        server: fra-1
        source:
          type: GIT
          repository: https://git.example.com/shop/web.git
          branch: main
        variables:
          - name: DATABASE_URL
          - name: SESSION_KEY
            writeOnly: true
        secrets:
          - gitToken
    databases:
      - name: main
        engine: POSTGRES
        version: "18"
        secrets:
          - password
```

- The same settings always make the same bytes: lists and keys have a fixed order, and there is no id and no time of the export in the file.
- A setting that was never set is left out.
- `version` changes only when a file of the old version would mean something else. Within a version, fields may be added, so ignore those you do not know.
