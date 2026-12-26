# Move from Portainer

Copy your Portainer stacks, with their variables, ports and volumes, onto a Tugra server, check them there, then switch over. Portainer keeps running the whole time and nothing on it is changed or deleted.

The import reads Portainer through its API with an access token. Each stack becomes one compose app in Tugra. The volume data is copied afterwards by a small helper that runs on the server the stack is on.

## Before you start

1. **A Tugra server for the apps.** A new, online server in Tugra: see [Add a server](add-a-server.md). It needs enough disk for your data.
2. **Your Portainer address and an access token.** In Portainer open **My account**, **Access tokens**, **Add access token**. Use an administrator's account: a token sees exactly what its user sees, so another user's token can miss stacks. The address is the one you open Portainer on, for example `https://portainer.example.com:9443`.
3. **The server your stacks run on can reach your hub** over HTTPS, and you have a shell on it. The volume data is sent from there.

## Steps

1. Open **Import** in Tugra and choose **Portainer**. Enter the address and the token, then press **Test connection**.
2. **Read stacks.** Tugra lists every stack the token sees. Choose the ones to move.
3. **Read the preview.** For each stack it shows the containers, volumes, variable names, ports and what changes. Under **Not moved** is everything that stays where it is, with the reason.
4. **Choose the target server** and clear what blocks the start: a server that is offline, a port already used there, an app of the same name, a file or variable that could not be read.
5. **Start import.** Each stack is created in Tugra, stopped. Nothing stops in Portainer.
6. [Copy the data](#copy-the-data), then deploy the apps in Tugra.
7. Check them, then point your domains at the Tugra server. Keep Portainer's stacks for a few days before you remove them.

The token is kept encrypted for one hour and never logged. It is read again when you start, to get the variable values and the config files. If it expires before that, connect again.

## Copy the data

1. In Portainer, stop the containers of the stack, so that nothing writes while its volumes are read. Stop containers, do not remove the stack: the helper finds a volume through the container that mounts it.
2. On the operation page in Tugra, open the volume copy and run the printed command on the server the stack is on. It finds the volumes, measures them and sends them to the Tugra server.
3. The page shows each volume with its number of files and its size, and whether the copy was checked.

A database in a stack (for example PostgreSQL or MySQL) is copied the same way, as the files of its volume. The app starts from the same image, so the files fit. That is why the database has to be stopped while they are read.

If a volume is used by more than one container, stop all of them.

A folder mounted from the server, such as `./data` or `/opt/shop/data`, becomes a volume of the app. Its files are copied only when you turn on **Include host bind mounts** before you copy the command. System folders are always refused. A folder and a folder inside it become two separate volumes; the preview warns you when a stack mounts both.

## What is mapped

| Portainer | Tugra |
|---|---|
| Compose stack | One compose app, from the same file |
| Stack variables, and `stack.env` | Variables of the app |
| Named volumes | Volumes of the app, with their data after the copy |
| Published ports | The same ports |
| Volumes without a name | Named volumes of the app, with their data after the copy |
| A folder mounted from the server | A volume of the app. See [Copy the data](#copy-the-data) |
| A single text file mounted from the server, up to 64 KB | A config file of the app, read from the container. The app can read it, not change it |
| `container_name` | A name the other containers of the stack still reach it under |
| Containers of a stack that are built elsewhere | The image name they run from |

## What is not carried

The preview lists each of these with its reason:

- Containers that are not part of a stack. Create them as a stack in Portainer first.
- Docker Swarm and Kubernetes stacks, and stacks that were started outside Portainer.
- Stacks whose compose file reads other files (`include`, `extends`, `configs` or `secrets` from files), or whose images are built from source that Portainer does not give.
- The link of a stack to its git repository. The app starts from the compose file as it is now.
- Registry logins. Add the registry in Tugra before you deploy a private image.
- Ports 80 and 443: Tugra's own proxy uses them. Add a domain to the service instead.
- Containers of a stack that are not in its compose file, and those left over from `docker compose run`.
- Volumes without a name of the second and later containers of a scaled service.
- Single files mounted from the server that are larger than 64 KB, or are not text, and more than 16 such files in one stack. They stop the import of their stack: mount the folder instead of the file, then read the stacks again.
- System folders and the Docker socket mounted from the server.
- Volumes no container uses, and images that exist only on the source server.

## Does it affect the source?

No. Tugra only reads Portainer. You decide when to stop the containers for the copy, and you start them again in Portainer if you go back. Tugra never deletes anything on the source.

## FAQ

**It says the token is not valid.** Create a new one under **My account**, **Access tokens**. A token stops working when its user is removed.

**A stack is missing.** The token's user may not open it. Use an administrator's token.

**A stack is listed under "Not moved".** Its reason says what to change in Portainer. Change it, then read the stacks again.

**Why can't I use a guided run?** The guided migration run is built for Coolify and Dokploy. A Portainer import runs from the wizard, MCP (`import_connect` with `sourceKind: "portainer"`) or the REST API.
