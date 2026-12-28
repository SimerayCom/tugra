# Import from the project file of another platform

**Import → Import from a file** reads the file in which another platform keeps the settings of a project and makes
apps and databases of it. It works in two steps: a **preview** that writes nothing, then **Create**. Nothing is
deployed by the import, and nothing on the other platform is changed or even contacted.

## The files it reads

| Platform | Files | One app for each |
| --- | --- | --- |
| Render | `render.yaml` | service; a scheduled job becomes a scheduled task of the app built from the same code and sees that app's variables |
| Fly | `fly.toml` | process group |
| Heroku | `app.json`, `Procfile`, or both | process type; the `release` process becomes the command before a deploy |
| Railway | `railway.json` or `railway.toml` | file (it describes one service); a service with `cronSchedule` is listed and not created |
| Zeabur | a template (`apiVersion: zeabur.com/v1`) | service |
| Dokku | `dokku.txt`, written by [this command](#from-a-dokku-server) | app |
| any | `.env` | adds values to the files above; alone, it makes one app with these variables |

Choose the files of one platform at a time, up to 512 KB each and 1 MB together. `railway.ts` is a program: it is never
run. Export its settings as `railway.json`.

## From a Dokku server

Dokku keeps the settings on the server and has no project file. Run this on the Dokku server and choose the `dokku.txt`
it writes:

```bash
{
  ask() {
    echo "\$ dokku $*"; out=$(dokku "$@" 2>&1 </dev/null); code=$?
    printf '%s\n' "$out" | sed -e 's#://[^/@ ]*@#://#g' -e 's/^\( *Docker options [^:]*: *\)[^ ].*$/\1set/'
    echo "[exit $code]"
  }
  ask version; ask plugin:list; ask apps:list
  for app in $(dokku --quiet apps:list); do
    for q in apps:report builder:report config:keys docker-options:report domains:report git:report ports:report ps:report ps:scale resource:report storage:list; do
      ask "$q" "$app"
    done
  done
} > dokku.txt
```

It only reads. Of variables it asks for the names; a login inside a repository address and the values of Docker options
are left out. For the values of an app, export them into a file named after the app and choose it together with
`dokku.txt`:

```bash
dokku config:export --format envfile shop > shop.env
```

`shop.env` goes to the app `shop` and to no other. A value from any other `.env` goes to an app only when no second app
names that variable, because the apps of one server have nothing to do with each other.

- Each app needs its repository, which Dokku only knows when it was deployed with `git:sync`. Enter it in the preview,
  one for each app. An app that was deployed from an image runs that image.
- Only the `web` process comes over. Add an app for each of the others.
- Databases of Dokku plugins are not read. Create them here, move their data and link them to the app.
- Scheduled tasks and health checks that are written in the repository (`app.json`) are not in Dokku's answers.

This was made with the output of Dokku 0.38 for apps that were not built yet. Compare the preview with your apps before
you create them.

## What comes over

- The repository and branch or the image, the folder, the kind of build, the build and start commands, the command
  before a deploy, the port, the health check, memory and CPU limits, the restart policy, volumes, watched paths and
  scheduled tasks. A setting is taken only when it passes the same checks as one you type in.
- PostgreSQL and Redis databases of Render and of the Heroku add-ons. They are created empty, and the variable that
  held their address is linked to the new database. Move the data yourself, from a dump for example.
- Variables with their values. A value that the platform would generate is generated here, once for all apps that share it.

## What the preview lists

- **No value yet**: variables whose value is not in the file, by name and with the reason. Most platforms keep secret
  values outside the project file: export them as a `.env` file and paste it into *Variables*. The processes of one
  Fly or Heroku app all get them, as they do there. Of other files with several apps, each app gets the variables it
  names, and names that no app uses are listed. Dokku has [its own rule](#from-a-dokku-server).
- **Not carried over**: every setting that has no counterpart here, whose value cannot be used, or that the import does
  not know. Nothing is dropped without a line.

Domains are listed and not added: add each one when its DNS points to the server. Volumes are created empty.

## Before the first deploy

Fill in the missing values, start the databases and move their data, then deploy the apps. Run the same import again
after a failure if you like: what already exists under the same name in the environment is left alone.

## Permissions and secrets

The import needs *Configure apps* in the team of the server, and *Manage databases* when databases are created or linked. An
API token needs the `write` scope (`POST /api/v1/import/platform-file/preview` and `/apply`). The files are read on
each call and not stored. The preview, the error messages and the audit log name variables and never contain a value.
