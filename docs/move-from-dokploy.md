# Move from Dokploy

Copy your Dokploy projects, apps, compose stacks, databases and domains onto a Tugra server, check them there, then switch the domains over. Dokploy keeps running while you prepare, and you can go back until the switch.

## Before you start

1. **A Tugra server for the apps.** A new, online server in Tugra: see [Add a server](add-a-server.md). It needs enough disk for your data (a database copy can need about twice its size while it runs).
2. **Your Dokploy address and an API key.** In Dokploy open **Profile, API/CLI** and generate a key as an **owner or admin**. A key belongs to one organization; a member's key does not reach every project.
3. **For HTTPS on the new server:** a real contact email for Let's Encrypt, and either a Cloudflare credential in Tugra or willingness to edit DNS by hand.
4. **The Dokploy host can reach your hub** over HTTPS. Database and volume data is pulled by a small helper that runs on the Dokploy host.
5. **A shell on the Dokploy host** for the data steps, and on every remote server Dokploy deploys to that has something to move. With several Swarm nodes, read [Several Swarm nodes](#several-swarm-nodes) first.

## Steps

1. Open **Import** in Tugra and choose **Dokploy**. Enter the panel address only (the API path is added for you) and paste the key.
2. Choose what moves: everything, or whole projects.
3. Read the **preview**. Blockers must be fixed or acknowledged; notes are things Tugra does not carry over. Open **Review & rename** to change names, projects and environments.
4. Choose the **target server**.
5. Press the start button of the review, leave **Dry run first** ticked and start the run. It walks through every step, writes nothing, and lists what would block you. Repeat until it is clean.
6. Start the real run from the finished dry run. It asks for you at these points:
   - **Data check:** it prints a command. Paste it on the Dokploy host. It finds and measures the databases and volumes, and copies nothing yet.
   - **Freeze:** the listed apps are stopped. This opens the downtime window. See [Stop the source](#stop-the-source).
   - **Data copy:** it prints a second command. This one copies the databases and volumes, so the downtime depends on how much data you have.
   - **Dark deploy, certificates and checks:** the apps start on Tugra without public traffic and are tested on a temporary address.
   - **Approve the switch:** you read the report, type the target server name and approve.
   - **Cutover:** the point of no return. Tugra changes DNS (Cloudflare) or shows you the records to change, then watches the apps and writes a report.
7. Check your sites on the new server. Keep Dokploy for a few days before you remove it.

The run itself is described in the [guided migration runbook](runbooks/guided-migration.md).

## Stop the source

**Who freezes the source** in the start form decides who does this:

- **Manual (printed steps)**, the default. Stop each listed app in Dokploy, then confirm.
- **Agent on the source host.** Add the Dokploy host to Tugra as a server first, and under **Advanced options** let the Tugra agent run the migrator as well. Tugra recognises the host by the address of the panel you connect with: its IP address, or a domain whose DNS points straight at it (not through a proxy). Tugra then scales the listed Swarm services to zero, stops the containers of the compose apps, records what it stopped, and starts exactly that again if you abort. It needs a Dokploy with one Swarm node, and moves one source server per run.

By hand, use the **Stop** button of each app in Dokploy. Do not use `docker stop` for apps and databases: Dokploy runs them as Docker Swarm services, and Swarm starts a new container as soon as one stops. From a shell, this does the same as the button:

```bash
docker service ls                          # the service name is the app name Dokploy shows, with a suffix
docker service scale web-a1b2c3=0          # stop; scale back to the old number to start again
```

A compose app of the `docker-compose` type is not a Swarm service: stop that one with its button. For the `stack` type, the button removes the stack; **Deploy** brings it back.

A database that is copied with a dump keeps running until its dump is done. The advanced option **Let the migrator stop the source writers itself** is off by default. With it on, the helper scales down each service whose volume it copies and scales it back up if that copy does not complete. After a completed copy the service stays stopped. The helper stops those services first and copies the databases after that. It stops nothing else. Before you run the copy command, stop every other app that writes to a database yourself: apps without a volume, compose apps, apps whose volume you left out, and apps with a bind mount when **Allow bind-mounted apps** is off. **What an app writes to a database after its dump is lost.** An app whose copy fails is started again. If it writes to a database, stop it by hand and start the move over instead of only running the command again.

## What is mapped

| Dokploy | Tugra |
|---|---|
| Projects and their environments | Projects and environments |
| App built from a git repository | Git app with its branch, build type, watch paths, auto-deploy and git submodules settings |
| GitHub App connection | The same GitHub App, linked to the apps that use it |
| App from a Docker image | App from the same image |
| Compose project | Compose app, from the stored file or the repository, with its git submodules setting |
| PostgreSQL, MySQL, MariaDB, MongoDB and Redis | A Tugra database of that engine, with its image, user, database and password |
| Variables, with `${{project.X}}`, `${{environment.X}}` and `${{X}}` references | Variables with the resolved values |
| Domains, paths, redirects and HTTP basic auth | The same on the Tugra app |
| Published ports, start command, memory and CPU limits | The same on the Tugra app |
| Volumes | Volumes at the same container path, with their data |
| Bind mounts | Volumes at the same container path. Their data is copied only with **Allow bind-mounted apps** on, and never from system paths such as `/etc` |

Variables that point at a database by its Dokploy name are changed to the address of the Tugra database.

## What is not carried

Read the notes of each app in the preview, and this list:

- **File mounts.** Dokploy keeps their text itself, not in a volume. Add each file to the Tugra app before it goes live.
- **The Swarm side of a `stack` project.** Tugra starts the file with Docker Compose on one server. Its services are not spread over the nodes of the swarm. A file with a `driver: overlay` network is refused: remove that line in Dokploy or in the repository before you import.
- **Randomized names.** With **Randomize** on and a suffix set, Dokploy adds that suffix to the names of the services, volumes and networks. On Tugra they have the names in the file, so an app that reaches a service by its suffixed name does not find it any more.
- **Data of a compose app, its databases included.** The volumes in a compose file start empty on Tugra, and the run does not copy them. The preview names them, or says that it cannot when the file is in a git repository. Copy the data yourself before you approve the switch.
- **The number of replicas.** Set it on the Tugra app.
- **The custom command of a compose app.** Tugra starts the compose file itself, at the path set in Dokploy. If the command names another file, an env file or a profile, put that into the compose file and the variables of the app first.
- **The sign-in to GitLab, Gitea or Bitbucket.** The repository address moves, also of a self-hosted server. For a private repository, connect the Gitea account in Tugra, or give a GitLab or Gitea app an access token, before you deploy. For Bitbucket, or to use a deploy key, first change the repository address to its SSH form.
- **libSQL databases.** The preview marks them as a blocker; leave them out, then create the database in Tugra and copy its file yourself.
- Registry credentials and build secret values. Add the registry in Tugra before you deploy a private image.
- Start commands that contain a password or token. Set them in Tugra by hand.
- A start command on a database, for example `--mysql-native-password=ON`. Check that your clients can log in before the switch.
- Uploaded (drop) sources. They exist only on the Dokploy host.
- Deploy on git tags. Tugra deploys on push, so auto-deploy is off for those apps.
- Domains of the services in a compose file that comes from git, preview domains and disabled domains.
- Swarm service labels.

Compose files are checked before they are deployed, and a file that reaches outside its own app is refused. The common cases in Dokploy files:

- `dokploy-network`, or any other `external` network: remove it. Tugra connects the app to its proxy itself. An external network works only when it is granted to the app in its network settings.
- `external` volumes.
- Bind mounts with `..`, for example `../files/data`, or with a variable in the path. Use a named volume or a path such as `./data`.
- Host networking, privileged mode and the Docker socket.

## Several Swarm nodes

The helper reads Swarm services through a manager node, and copies a volume only when all tasks of its service run on that same node. So run its command on a manager. For a service whose data is on a worker, either move the service to the manager in Dokploy together with its data, or leave the app out of the run and move it by hand.

A service that is scaled to zero no longer shows which node holds its data, and the helper then refuses it. Turn on **Let the migrator stop the source writers itself** when you start the run, leave the services with volumes running at the freeze, and stop the others.

When a copy does not complete, the helper starts the service again and pins it to the node it ran on with the placement constraint `node.id==<id>`, because Swarm could otherwise start it on another node with an empty volume. The helper prints this. Keep the constraint for as long as the service uses that volume: without it, the next start can land on another node with an empty volume.

If you start such a service again yourself, for example to go back to Dokploy after the move, pin it in the same step: `docker service update --constraint-add node.id==<id> --replicas=<count> <service>`. `<id>` is the node the helper ran on: `docker node ls`, run on that machine, marks it with a `*`.

## Does it affect the source?

- **Until the freeze:** no. Tugra reads Dokploy through its API and changes nothing there.
- **At the freeze:** the apps you stop are down until the switch. Tugra never deletes anything on the source.
- **At the cutover:** only DNS changes.

## Roll back

- **Before the point of no return:** press **Abort**, then start the apps you stopped again in Dokploy, and the services the helper left stopped after a completed copy. Tugra stops its copies and restores the DNS time-to-live. Nothing is deleted on either side.
- **After the point of no return:** **Reverse** restores the Cloudflare records Tugra changed. Records you changed by hand, you change back by hand. Reverse does not start anything in Dokploy: start the stopped apps there first, or visitors reach a stopped site. Data written on Tugra after the switch is **not** copied back.

With several Swarm nodes, read [Several Swarm nodes](#several-swarm-nodes) before you start a service with a volume again.

## FAQ

**401 or "check the API key".** The key is wrong, or it is not bound to an organization. Generate a new one under **Profile, API/CLI**.

**403, or projects are missing.** The key's role does not reach them. Use an owner or admin key.

**429, rate limited.** Generate the key in the Dokploy dashboard and connect again.

**The session ended while I was reviewing.** The connection lasts one hour. Connect again with the key.

**Can I move in place, on the same server?** Dokploy moves to another server.
