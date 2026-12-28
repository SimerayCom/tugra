# Export the settings of a project

*Export settings* on the page of a project makes one file, `tugra.yaml`, with the settings of all its environments, apps and databases. Keep it in git to see what changed, compare two environments, or read it when something has to be built again by hand.

Tugra cannot read the file back in yet. It is no backup either: it holds no data and no secret values. For those, see [backups of the hub](disaster-recovery.md) and the backups of each database.

## Make one

- **Panel:** open the project and choose *Export settings*.
- **CLI:** `tugra projects export <project id> -o tugra.yaml`
- **API:** `GET /api/v1/projects/<project id>/export`, which answers `{ "fileName", "yaml" }`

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
