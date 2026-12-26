# Compose apps from a Git repository

A compose app either holds the file you pasted, or reads it from a Git repository on every deploy. This page is about the second.

## Which file is deployed

**You set a path** (for example `deploy/stack.yaml`): exactly that file is deployed. If it is missing, the deploy fails.

**You leave the path empty** (shown as *Automatic*): Tugra looks at the repository root and takes the first of these that exists:

1. `docker-compose.yml`
2. `compose.yaml`
3. `compose.yml`
4. `docker-compose.yaml`

`docker-compose.yml` comes first so that an app keeps deploying the file it always deployed. The other three follow Docker Compose's own order.
The deploy log names the file that was used and any other candidate that was left out, the app's source settings show the file of the running
deploy, and *Preview resolved compose* shows the file it rendered.

The automatic setting is stored as `docker-compose.yml`, so the API and the CLI report that value, and sending it means "automatic". To
require that one file and fail without it, set the path to `./docker-compose.yml`.

## Override files

`compose.override.yaml`, `docker-compose.override.yml` and the like are **not** picked up: Tugra passes one repository file to Docker Compose.
Put what you need into that file, or use `extends`.

## Private images

When a service uses a private image, or is built from one, give the app a login under *Configuration > Build > Source credentials > Registry login*:
one of the team's registries, or a user name and password for this app alone. The password is stored encrypted and is never shown again. A Git
app has the same setting for a private base image. The preview of a pull request is built without the login when the app is a Git app. The
preview of a Compose app uses it, because its services need their images.

A private image that an app got with its login stays with the app's project: an app of another project can use it only with a login that can
read it. An image anybody can download is open to every project.

## Checks

The file found this way goes through the same checks as a path you set: symbolic links that leave the repository are refused, the file and
what it extends are scanned before Docker Compose reads them, and the rendered stack must pass the compose policy before anything runs.
