# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- **An update no longer asks for far more free disk than its backup needs:** the check before an update counted the whole size of the hub's database for the restore point, while the compressed file is often a small part of it, and could refuse an update that had room. When earlier restore points exist, it now asks for twice the largest of them, and for at least a tenth of the database. A first update still goes by the size of the database.
- **The monthly restore test of the hub leaves nothing behind:** the temporary database it restores into was removed without its unnamed volume, so every test left a copy of the hub's data on the hub's disk. It now goes with the container. Volumes left by earlier tests can be removed with *Clean up now* on the hub's server when *Also unused volumes* is on.
- **Test runs on your own servers have the same host name every time:** a test container used to get a random one, so tests that read or record the host name saw another machine in every run. It takes effect on a server once its agent is updated.

## [0.1.0-beta.106] - 2026-12-29

- **Observe data that was half written is finished, not doubled or forgotten:** when the answer to a write got lost, Tugra looks whether the file is there before it writes it to another destination, and no file is left in a store without Tugra knowing of it. A store that has trouble is tried less and less often instead of every minute, one that refuses the data about every 30 minutes or as soon as its destination is corrected, and the *Observe* tab says what the data waits for.
- **A replaced sending token stops at once everywhere:** when several copies of the hub run, each of them now refuses the old *Observe* token, and data of an app whose collecting is turned off, from the next request on. While the database cannot be reached the hub answers `503` and lets nobody in.
- **The alert about a missing backup is not lost:** it used to count as sent even when no notification channel took it, and was then silent for up to 30 days. Now it stays owed until a channel accepts it, only the channels that could not take it are tried again, and *Backup health* says why it waits. This covers databases, app volumes, object storage and the restore test. The news that a backup works again goes to the channels that got the alert.
- **A cleanup never meets a build:** every way to a disk cleanup (the schedule, a full disk, *Clean up now*, an approved list, and the build cache removed with an app) now looks first whether a deployment or a build runs on the server, and new builds wait in the queue until the cleanup is over. The image a move makes before it stops the app counts too; a move waits up to ten minutes for a cleanup that had already started. An automatic cleanup is put off and tried again, and the server's page says so; one you ask for is refused with the reason, and an approval stays valid. When Tugra cannot find out, nothing is removed.
- **The automatic cleanup removes unnamed volumes only, on every Docker version:** with *unused volumes* switched on, a server with a Docker version before 23 also lost named volumes that no container used at that moment. On such a server the automatic cleanup now leaves all volumes.
- **A cleanup removes only the volumes you approved:** the list before *Clean up now*, and the one that waits for approval, now names every unused volume, and the server looks at each again right before it is removed. One that is used by then, or was made again under the same name, stays. A cleanup started without such a list leaves all volumes: over the API, send the `preparedAt` of the preview to `POST /fleet/cleanup/start` or `POST /servers/{id}/cleanup/approve`. An agent that is not up to date yet keeps the volumes and cleans up the rest. Automatic cleanups that do not ask first work as before.
- **A backup that stops the app runs alone:** two backups with *Stop the app while a volume is copied* on the same volume, or on two volumes of one container, no longer overlap, so none starts the app in the middle of the other's copy. The second one ends before it stops anything and says why; two schedules of one app wait for each other. On a server that cannot lock the volume such a backup is refused instead of running unprotected.
- **A backup that stops the app says two things:** how the copy ended, and whether the app runs again. A copy that failed is no longer hidden behind an app that did not start, or the other way round. When the connection is lost in between, Tugra looks once the server is back and starts what that backup had stopped, once, unless the app was stopped, deployed again or moved since. An app that stays down is reported on its own.
- **A log sent for an AI analysis is masked first:** *Analyze with AI* sends the end of a deployment log to the provider your hub is set up for. The app's secret values, and whatever is assigned to a name that looks like a secret, are hidden in it now, whoever asks. When the values to hide cannot be read, nothing is sent.
- **An AI analysis shows what it sends first:** *Analyze with AI* now opens the masked text, the provider and the model, and nothing leaves the hub until you press *Send*. If the log, the hidden values or the model changed in between, nothing is sent and you see the new text. In the API, `POST /apps/{id}/deployments/{depId}/analyze` now sends only with the `digest` from `GET /apps/{id}/deployments/{depId}/analysis-preview`; without it the answer is 409.
- **Observe data is not deleted by a missing setting:** the traces, logs and metrics of an app were removed when only its collecting settings were missing from the database. Now they go only when the app itself was deleted. The *Observe* tab says when the settings are missing or not valid, and nothing is deleted until you save them again.
- **Telemetry hides more before it is stored:** a number or a yes/no with a name like `password` is hidden like a text, and so are secrets and personal data in the unit of a metric and in the name of a service. Ordinary numbers, counts of tokens and ordinary service names stay as they are. Data stored earlier is shown with the same fields hidden.
- **Order a server at Contabo:** the page for a new server shows each plan with its monthly price, the date and source of that price and the contract it starts, and orders nothing before you agree to it. An order that got no clear answer is never sent twice. Tugra cannot end the contract: that stays in Contabo's control panel.
- **One-click DNS at Contabo:** a team can add its Contabo login as a DNS credential, and Tugra creates and switches records there. Certificates for wildcard names still need Cloudflare or DigitalOcean.
- **Long app logs show their newest lines:** a log over 64 KiB lost its end, the part that says why an app fails, in the panel, the API and the MCP tools. It keeps the end now. The MCP log tools return `lines` with `truncated` instead of one text cut after 2,000 characters.
- **MCP answers carry less that can harm:** credentials inside any text are hidden for a token without `read:secrets`, characters that cannot be seen are taken out, and a very long answer is shortened and says so. `setup_app_domain` with `overwrite` first shows the records it replaces and asks for the token of that preview; `set_env_var` asks for the app's name for a variable that decides which code runs. The call limit also holds while Redis is down.
- **App logs hide more for a token without `read:secrets`:** passwords with a `/` in a URL, tokens used as the user of a URL, and the signature or token of a link.
- **A build on the new server after a move (new, off by default):** the build cache does not move with an app, so its first deploy on the new server builds everything again. Tick *Build once on the new server after the move* and the version that runs is built there once more when the move, or the move of the whole project, is over. It waits until nothing else builds on that server and gives way to a deployment. The app keeps running, and a build that fails changes nothing.
- **Secret stores in more places (Pro):** a compose stack that is imported can read its variables from a connected secret store instead of copying them, like an app. A variable of an app that runs already can be bound only when the store holds the value the app uses now, so the next deploy changes nothing; that is the way for an app that was taken over in place. Over MCP: `list_env_secret_refs`, `bind_env_secret`, `unbind_env_secret`, and `import_apply` takes the same choices with the `write` scope. See [External secrets](docs/external-secrets.md).
- **Live progress where it was missing:** importing monitors, settings, a project file or another platform's file, and restoring a volume, now show how many items are done, a bar, and the state and error of each one. A reload or a dropped connection does not lose the run: it goes on in the hub and the page finds it again. The same live view is used for restore tests, the backup and restore test of the hub, database start and point-in-time replays, image checks, deployments, test runs, cluster changes and the update checks on the dashboard. API: send `x-run-key` with the request and read `GET /run-progress/{key}`.
- **Nightly updates on many servers at once:** select servers in the list and set one hour for all of them, or turn the nightly installation off. Protected servers are left out. Whether a server may restart after an update is still decided on its own page. The bulk update check now also counts the security updates.
- **Point-in-time recovery for MongoDB (new, off by default):** turning it on restarts the database as a one-node replica set with a key file; apps on the database network keep their address. The oplog is stored at the backup destination every few minutes, and a restore builds a new database from a base backup plus that oplog. A database with a public port, an existing replica set or cluster, or one that was taken over with its own start command is refused. If the oplog rolls over before it is stored, you are alerted and a new base backup is taken.
- **Point-in-time recovery for MySQL and MariaDB (new, off by default):** the switch that Postgres databases have. Turning it on restarts the database with the binary log on; closed log files are stored at the backup destination and removed from the server, and a restore builds a new database from a base backup plus those files. The database image must ship `mysqlbinlog` or `mariadb-binlog`; clustered servers are refused.
- **Write-only variables (new):** a variable of an app, or a shared one, can be marked *Write-only*. Deploys use its value and nobody can read it back, in the panel, through the API or in the app's logs. Existing scripts that read an app's variables, change one and send all of them back keep working: a write-only variable they did not get stays as it is, and only `remove` in `PUT /apps/{id}/env` deletes it. Before you go back to an older version, know that it shows these values again. See [Security](docs/security.md).
- **Planned maintenance (new):** *Uptime → Maintenance* holds back the alerts of chosen monitors and servers while you work, once or every week. Outages stay in the history, and what is still down at the end is announced then. A notice on a status page can hold back the alerts of its monitors too. See [Alerts](docs/alerting.md).
- **Take an outage, or let it go further (new):** *I am on it* on a monitor that is down stops its reminders. A monitor can name further channels that are told when nobody has taken an outage after some minutes.
- **Checks from several places (new):** an HTTP or TCP monitor can also be checked from up to eight servers of the team. It counts as down only when more than half of the places that could look say so, so a problem of the hub's own connection is no outage. A server needs the new permission *Checks from this server*, which is off until you turn it on, and an up-to-date agent.
- **Several status pages:** a team can have more than one. Before you go back to an older version, know that its *Delete page* deletes all pages of the team.
- **Import from a file (new):** *Import → Import from a file* makes apps and databases from the project file of Render, Fly, Heroku, Railway or Zeabur. The preview names every variable without a value and every setting that does not come over. Nothing is deployed. See [Import from a file](docs/import-from-a-file.md).
- **Import from Dokku (new):** the same screen shows a command for the Dokku server that writes the settings of its apps to a file, without any value of a variable. The preview turns it into apps; the repository of each is entered there.
- **Deployments on commits and pull requests (new, off by default):** an app can show its deployments as a status on the commit, and each preview as one comment on the pull request that is kept up to date. For GitHub, GitLab, Gitea and Forgejo. Everybody who can see the repository sees them. See [Connect GitHub](docs/connect-github.md#6-show-deployments-on-commits-and-pull-requests-optional).
- **Before a deployment starts (new, off by default):** an app can ask for an approval, for passed tests of the same commit, for an image without known vulnerabilities from a level you choose, and for freeze hours in which nothing new starts. A rollback never waits, and *Deploy anyway* is there for an emergency and is recorded. Two new notification events tell the team what waits and what was stopped. Channels that take the whole *Deploy* category get them too.
- **Export settings (new):** the settings of all apps and databases of a project as one `tugra.yaml`, from the project page, the API or `tugra projects export`. Values of variables and other secrets are not in it, only their names. The same settings always make the same file, so it can be kept in git and compared. See [Export and apply the settings of a project](docs/export-settings.md).
- **Apply a settings file (new):** the exported file can be read back in, from the project page, the API or `tugra projects apply`. You see every difference and confirm it before anything is written. What the file does not name stays, apps and databases are deleted only when you choose them, and nothing is deployed.
- **Agent:** background processes that a finished command leaves behind are now collected when they end. Before, a long-running agent container kept a dead entry for each of them in the process table. The agent's container shows two `tugra-agent` processes from now on; the first one only watches the second.
- **Age of the values (new):** *Shared Variables* lists every variable of the team with the age of its value and when it was last read, the oldest first.
- **Audit log:** reading a secret value is recorded, and so is an API token that was refused, from the API and from an AI assistant. The same thing repeated within an hour is one entry with a count and the last time. The CSV exports have two more columns at the end for them.
- **Before you update: HTTP health checks.** A deploy now fails when the app does not answer its HTTP health check at all. An existing app with a domain or host port still goes live with a warning until one of its versions answers for the first time. New apps, and apps whose check expects an exact status or text, are strict at once. When a deploy starts to fail, check the health path and port.
- **Before you update: previews.** The preview of a Git app is built without the registry login of its app, so a preview that builds from a private base image fails. Previews of Compose apps still use the login.
- **Before you update: scripts and the API.** `failureReason` of a deployment can now have ten values: `build_oom`, `build_failed`, `app_exited`, `source_not_found`, `registry_login`, `health_check`, `port_problem`, `missing_env`, `disk_full` and `interrupted`. The agents keep working with the new panel and do not have to be updated at the same time.
- **Before you go back to an older version** some settings have to be changed by hand. Remove the members whose role is limited to projects, or give them the *Viewer* role with chosen projects. Set volume backups that use *Start it again before the upload* to stop the app for the whole backup. The full list, and the corrected commands to restore the snapshot, are in [Disaster recovery](docs/disaster-recovery.md#before-you-go-back-to-an-older-version).
- **Updates and restores:** *Update anyway* no longer cuts off a restore that runs. In the API, `force` alone answers `409` with the list, and `cutRestores` with the ids agrees to it.
- **Restore tests** run every week in new teams. In existing teams they stay off, and one notice offers to turn them on. A test needs free disk for 1.1 times the data plus 2 GiB, and enough memory. Without that it is recorded as skipped with the reason, and one started by hand answers `409`.
- **Backups in use:** a backup that is being restored or tested cannot be deleted; the answer is `409`.
- **Automatic disk monitors** whose alarm is set above 80 % now also warn at 80 %, on the channels linked to them.
- **Monitors for scheduled jobs** show the output a job sent to members who may set up monitors or configure the app. An API token also needs `read:logs`.
- **Members with chosen projects** see only the containers, history and records of those projects on the server and team pages. They save a view of the server list for themselves, no longer for the whole team.
- **Test runs (new, off by default):** run a project's tests in an isolated container on a server you choose, from the API, the CLI (`tugra test`) or an AI assistant. The hub queues the runs, says why one waits and keeps for how long, gives each its own CPU and memory, and frees them only when the server confirms that nothing is left. The hub owner turns it on in Settings; the server needs the *Test runs* permission and an updated agent. See [Test runs](docs/test-runs.md).
- **API tokens and roles:** a new `tests` scope to start and cancel test runs, and a new *Test runs* permission for servers. A token with the `admin` scope can already do what `tests` allows; other existing tokens need the new scope. A token with `tests` can also read, as every token can. No server has the new permission until you grant it.
- **Updates check who built the images.** For an official release the updater now also verifies each image's public build attestation (Sigstore), so a release key alone is not enough to install an image. The release's compose file and scripts are held to the same proof before they replace yours. It reads the attestation from `ghcr.io`: the updater container needs outbound access to it and to `pkg-containers.githubusercontent.com`, where it sends downloads. `TUGRA_PROVENANCE_CHECK=0` in `.env` turns this off. It applies from the update after this one. See [Upgrade](docs/upgrade.md).
- **New look for the panel:** buttons, badges, cards and empty screens now come from one set of parts, with the same colours in the dark and the light theme. A deployment shows its state in words, and *Busiest servers* shows CPU, RAM and disk next to the trend lines. The side menu, the top bar and the menus follow the same look, no text is smaller than 12 px, and a tablet held upright gets the menu as a drawer. Servers, apps, databases, containers and the fleet are drawn by one table: on a phone every row becomes a block with the name of each value in front of it. Charts, filters and page titles are the same on every page. Check boxes and selection lists follow the dark and the light theme, with a larger area to tap on a phone, and section headings are written in normal case.
- **Guided migration from Coolify:** the first command of the data step now also covers volumes. Before, an app or service whose data is only in a volume (SQLite, for example) ended with "nothing to copy" (`noTargets`) when that first line was used. Each command is shown once, the migrator says when it leaves volumes out, and an item whose source server is unknown is named instead of waited for.
- **Object migration: compare every object.** After the final pass you can now have every object of the copied buckets read on both sides and compared by content, in the background, from the panel or with `tugra objects verify-content`. *Verify* still compares keys, sizes and a random sample.
- **Volume backups: a consistent copy with a shorter stop.** Next to *Stop the app while a volume is copied* there is now *Start it again before the upload*: the volume is copied on the server's disk, the app starts again, and the backup is uploaded from the copy. It needs free space for that copy and says so before it stops anything.
- **More of the agent's work runs from its own catalog.** For volumes, container health, package lists, the cleanup preview and the everyday swarm calls the hub now sends the name of an operation instead of a script, when the agent is of the same version; older agents work as before. A server can also be told to refuse signed scripts for cleanup. See [Security](docs/security.md).
- **A new database can take its password from a secret store** (Vault or Infisical, Pro): choose the store and the location in *New resource*, or send `passwordFrom` to `POST /databases`. The value is read once and kept encrypted. See [External secrets](docs/external-secrets.md).
- **Certificate keys:** `ACME_KEY_TYPE=RSA4096` in the hub's `.env` makes the proxies ask Let's Encrypt for RSA 4096 keys instead of EC384, for visitors with a very old client. Without it nothing changes and no proxy is recreated. The key type is for new certificates: a renewal keeps the key a certificate already has. See [Domains and TLS](docs/troubleshooting/domains-and-tls.md#key-type-of-the-certificates).
- **Post-quantum SSH only (new, off by default):** *Server → Maintenance* can make a server's SSH accept only post-quantum hybrid key exchanges. You first see what would go away and who logged in lately, then run a 15-minute trial that the server ends by itself unless you keep it; undo works at any time. Older SSH clients cannot connect while it is on. See [Security](docs/security.md#post-quantum-ssh-on-your-servers).
- **CLI:** `tugra` starts again. Every command, `--help` included, ended with "cannot add alias 'server'".
- **CLI output:** text that comes from the hub is shown on a terminal without control codes, so the colors of a log are gone there. A log written to a file or a pipe is unchanged.
- **Selection lists** whose first choice stands for nothing chosen, such as *No folder* or *Public Git Repository*, show that choice instead of "Select…".
- **Compose exceptions:** a refusal names its rule more exactly. When a deploy with a running exception is refused, the message names the rule: give the exception for that one.
- **Errors (new):** errors of apps are grouped, so that a thousand of the same are one entry with its count, first and last release, and state: open, resolved or ignored. A resolved error opens again when it is seen in a release that has the fix. They are found in the OpenTelemetry data an app sends to *Observe*, with nothing more to set up, and can be read from Firebase Crashlytics with a key that may only read. In the panel under *Errors*, in the API under `/errors`; see [Errors](docs/errors.md).
- **Alerts about errors (new):** a channel can take the new category *Errors of apps*. It is told when an error happens for the first time, comes back after it was resolved, or happens much more often than usual, and again when it is over. *I am on it* stops the alerts of an error, and a source can name further channels for when nobody does. Many at once are one message, and planned maintenance holds them back. The text of an error is never sent. Existing channels do not get these alerts until you choose the category. See [Errors](docs/errors.md#alerts).
- **Observe hides personal data:** e-mail addresses, phone numbers, public IP addresses, card numbers and IBANs are now hidden in new traces, logs and metric names before they are stored, next to the secrets. What is already stored stays as it is.
- **Observe:** a request with more than 150,000 metric points, or 50,000 spans or log records, is answered with `413`.
- **API tokens:** adding or changing a log drain answers with its `endpoint` and `options` only when the token has `read:secrets`. Reading a server's SSH key exchange settings needs the `deploy` scope.
- **Compose profiles:** a compose app's `COMPOSE_PROFILES` variable now turns on the services of the profiles it names. It had no effect before, so an app that already has it starts those services at its next deploy, and a value that is not a list of profile names stops that deploy with the reason.
- **Domain check:** a name that goes through Cloudflare to an app that is not set to *Only through Cloudflare* now says what that means: the app and its rate limit see Cloudflare's address, and the server also answers direct requests.
- **DigitalOcean DNS:** a team can now connect a DigitalOcean account next to Cloudflare. One-click domain setup, the DNS switch of imported apps and DNS-01 certificates work with it. A domain is only switched there while its nameservers are DigitalOcean's. Mail records and the proxy options stay with Cloudflare.
- **Servers with only an IPv6 address:** the hostnames of an imported app can now be switched to such a server with an AAAA record. The plan warns that the A records are deleted and that visitors without IPv6 need a proxy in front, and the switch asks you to accept that on its own (`--accept-ipv6-only`, `acceptIpv6Only`), since an empty IPv4 address can also be one that nobody entered. The domain check can ask for the certificate again there too.
- **Roles limited to projects:** a custom role can be made to work only in the projects you choose for each member. Such a member sees those projects only and can deploy, restart, stop and roll back the apps in them. For now it can hold the *Deploy apps* permission and no other. Existing roles are not changed.
- **Networks of a project (new, off by default):** with `PROJECT_NETWORKS=on` an app also joins a network of its own project at its next deploy. The shared networks stay, so nothing that works today changes. Previews do not join it. A new report for the hub owner (API) lists the apps of a server that share a network with other projects and the ones their settings point at.
- **Long operations:** scanning many servers and cleaning up a server now run in the hub: they go on when the page is closed and are found again by the next visit. A cleanup shows docker's output as it comes. A line on top of every page names what still runs, the Audit page lists the runs of the last week, and each one leaves its outcome in the audit log. A run cut off by a hub restart is now ended and says so. A rollout shows how far it is, how long it took and about how long is left. Moving a project, an app, volumes, buckets or PM2 processes, a campaign of moves and the DNS cutover show the same header with counts and time; an app move shows its log while it runs, and a PM2 move is found again after leaving the page. So do installing agents over SSH on Coolify's servers, taking a server over in place, cleaning Coolify up and retiring it. And a Tugra update, a one-click install, a panel domain change, re-encrypting stored secrets, a server reboot and forming a swarm.
- **Servers:** a click on a tag in a row filters the list by it.
- **Panel texts:** a text that read "3 server(s)" now says "3 servers", or "1 server", and deployment, import and notification statuses and team roles are words instead of codes such as `SUCCESS`. Preparation for other languages; the panel is still in English only.
- **App page:** a member who may deploy but not configure an app now gets the deploy, restart and stop buttons.
- **API tokens:** an expired token, or one about to expire, can be renewed with a new secret and expiry, and access a token no longer needs can be taken away, both in Settings.
- **Observe (new, off by default):** an app that uses OpenTelemetry can send its traces, logs and metrics to Tugra, which keeps them in your own S3 storage and shows them on the app's *Observe* tab: the slow and failed requests step by step, the log lines of a request, and each metric over time. You choose how many days and how many MB are kept. Secrets are hidden before anything is stored. No extra container is needed; deploy the app once after you turn it on. See [Observe](docs/observe.md). The upgrade adds two tables.
- **Deployments** show how long each stage took and what the build took from its cache. The size of an image is shown unpacked and compressed, so two servers can be compared.
- **Deployments** of an app without a health check are marked *not verified* instead of looking checked. The known secrets of an app are hidden before a deployment log is stored; logs from before the upgrade are hidden when they are read, as until now.
- **Known vulnerabilities:** the scan now also checks the npm and Python packages in an image, says which package to update to which version, and offers a deploy with a fresh base image. The card shows the date of the list it compares with, and does not call an image clean when that list is more than three days old. The first scan after the upgrade downloads two more public lists.
- **Clusters: an app with volumes stays with its data.** Added to a cluster, it runs on the server that has its volumes instead of always on the manager. A change that would start it with empty volumes is refused until you accept it, also when a volume is removed from the app and added again. An update stops the old copy before the new one starts, so the two never write to the same volume. Leaving a cluster removes the app's service and leaves the app stopped until you deploy it.
- **Clusters: host folders.** An app that mounts folders of its server can no longer be added to a cluster, which never mounted them. An app that is already in one goes on, and its deployment log says so.
- **Clusters: take a node out for maintenance.** *Drain* empties a node and *Return to service* takes it back. Draining or removing a node first lists what moves, what waits for its data and what stops, and goes on only after you confirm that list. A drain that would start one of your apps without its data is refused.
- **API and MCP:** removing a swarm node (`DELETE /clusters/{id}/swarm/nodes/{serverId}`, `leave_swarm_node`) now needs the `confirm` value of the preview; without it the answer is `409` with the list. Changing the cluster of an app (`PUT /apps/{id}/cluster-config`) needs the `deploy` scope. Three new MCP tools: `preview_swarm_node_drain`, `drain_swarm_node`, `activate_swarm_node`.
- **Stop a fleet run:** a scan, an update check, an OS update or a command over many servers can be stopped from its live view. Servers that have not started are left out, the ones at work finish, and the list shows which is which. In the API: `POST /fleet/jobs/{id}/stop`, `POST /bulk/{id}/stop` and `POST /rollouts/{id}/stop`; asking twice is fine. What a server answered in a fleet run is shown only while you may still operate that server, and what a command printed only while you may still run commands there. A result that is left out is marked `withheld` in the API and reads as not shown, not as failed.
- **Several hub copies (new, off by default):** with `HUB_HA=1` two or more hubs can share one database and Redis. One runs the hub, the others pass panel, API and agent connections on to it and take over when it stops. A copy that loses its turn sends nothing more to the agents, so a backup, a deployment or a removal is not started twice. A hub without the setting starts as before. See `docs/high-availability.md`.
- **Database backups and a hub restart:** a backup that ran while the hub restarted, or while the connection to its server dropped, stayed *Running* for ever and blocked every change of point-in-time recovery for that database. The hub now asks the server how it ended and records the real result; backups already stuck are closed after the upgrade. A scheduled backup waits for one that still runs instead of starting a second one next to it, and is tried again as usual when that one turns out to have failed.
- **Volume backups:** the backup and the restore of a clustered app's volume run on the server that holds the data; they could run on another one and save an empty volume. **Check the volume backups of your clustered apps after the upgrade.** A backup now fails when the volume does not exist, or is empty although earlier backups have files, and the earlier backups are then kept whatever the retention says. A volume of a clustered app is restored only while the app is stopped. The upgrade adds one column.

## [0.1.0-beta.105] - 2026-12-25

- **Security: hardened who can start a deploy, which address a git credential is used for, what a moved server and a preview take with them, how catalog templates are installed, the private image check and an MCP tool; update recommended.**
- **Upgrade note:** a token or CI job that creates an app and starts it in the same call (`deploy: true`) needs the `deploy` scope next to `write`; without it the answer is `403` and nothing is created. An app that uses a self-hosted Git source stops at its next deploy, and says why, when the port in its repository address is not the port of the source's address; the running version stays up, write the same port in both. Set `HUB_PUBLIC_URL` if your hub has none before you migrate data from another panel.
- **API tokens and roles:** creating an app with `deploy: true` also needs the `deploy` scope and the *Deploy* permission. Reading a server's log drains needs `read:secrets`.
- **Git sources:** the credential of a source is used for the source's own host and port only. A git address with unusual characters is refused with the reason; plain addresses of GitHub, GitLab, Gitea and others, with a port or a sub-folder, work as before. The repositories of a source are listed for members who have access to the whole team.
- **Previews** take the sign-in, IP allowlist, Cloudflare lock and rate limit of their app, on creation and at the next push. A variable added to the *excluded* list also leaves the previews that already exist, with their next deploy. A value for it can then be set on the preview itself.
- **Moving a server to another team** removes the copied DNS credentials from the server first, and stops with the reason when the server that has them does not answer.
- **Migrating data from another panel needs the hub's own address** (`HUB_PUBLIC_URL`, which the installer writes). Without it the step stops and says so.
- **Terminals and tunnels:** an open terminal is checked again while it is open and closes when the access or the token behind it ends. Setting up a Cloudflare tunnel stops when the wildcard name already has a DNS record that Tugra did not create.
- **Automatic agent updates:** a failed update stops the rollout for that team; the others go on unless several teams fail.
- **Templates, new installs only:** several templates now come with a generated password or key, and others are published on the server's loopback address until you give the app a domain; the template's description says so. Installed apps are not changed. New installs of Mosquitto and Unleash start with the current images again.
- **Unleash installed earlier from the catalog:** sign in once and set a new admin password; an update does not change an existing account.
- **Schedules after a hub restart:** a scheduled task, backup or cleanup that comes due before the server's agent has connected again now waits for it (up to three minutes) and runs once, instead of being skipped.
- **Import:** a login service (Authelia, Authentik and the like) that only defines the middleware protecting other apps is no longer imported as closed to everyone. More middlewares that are known only by their name are read as protection, so an app behind one is imported closed until you decide.
- **Compose:** a service that uses an image another service of the stack builds is no longer pulled from a registry when the two write the name differently (`app` and `app:latest`).
- **Nixpacks:** a build can now use a private base image with the app's own registry login.

## [0.1.0-beta.104] - 2026-12-24

- **Security: hardened what a team member can set for an app, what a build can read, and how Tugra finds its containers; update recommended.**
- **Docker options and compose files have new limits.** Log drivers that keep the logs on the server are accepted (`json-file`, `local`, `journald`, `none`); use a log drain to send logs elsewhere. A network named in the options must exist on the server and may not be one of Tugra's own (`tugra-apps`, `tugra-net` and `tugra-proxy` are fine). The address ranges of a compose file (`networks.<name>.ipam`) must be private and free on the server. Naming a volume or network of another project is refused when options are saved, cloned or moved; options that are already saved keep working. An image is given by name and tag, not by a bare image ID. The instance owner can allow another log driver, network or proxy labels for one app.
- **Private images:** when a deploy or a Dockerfile names an image of a repository that another project has a registry login for, Tugra asks the registry with the app's own login, and stops with the reason when it is not served. Public images keep the rule they had: a registry that is down does not stop a deploy of an image that is on the server.
- **Build caches are kept per app** (`RUN --mount=type=cache`), so the first build after the update starts with empty ones.
- **A compose deploy pulls and builds its images as a step of its own**, before the pre-deploy hook and `up`.
- **A log drain that is pointed at another host** asks for its token again.
- **Templates that control the server** (Portainer, Dozzle, Jenkins, WireGuard Easy and others that use the Docker socket, privileged mode, a host namespace or strong kernel capabilities) need the terminal permission to install or clone, to set deploy hooks or scheduled tasks, and to run such a task by hand. Team owners and admins have it. Apps that are already installed keep working; redeploy an installed WireGuard Easy once.
- **Upgrade note:** these stop at their next deploy and say why; the running version stays up. An app with another log driver, with a network address range that is not private, or with an environment option that has no value (`-e NAME`). On a single server, an app whose image has labels of its own in the `traefik.` or `tugra.` namespace, or was built by compose under the project name `tugra` or `tugra_...`, and an app whose options name a network of Tugra's own. A Nixpacks, Railpack or Heroku app whose repository has a symlink to a file outside it, and a Dockerfile path outside the repository. A Dockerfile that starts from another app's `tugra_...` image. For a compose app from before 0.1.0-beta.91, an admin can allow the address range for a time with a policy exception (`network-address`).
- **A hostname belongs to one app.** Creating, exposing or changing an app's domain is refused when another app already holds that host (a team's own apps can still share one under different path prefixes); what an app already holds can be saved again.
- **GPUs:** a list of several devices (`device=0,1`) now reaches Docker correctly, and a new GPU value is refused for compose and swarm apps, where nothing applied it.
- **Coolify import keeps more app settings:** GPU access and the deploy commands of compose apps. What is left to you, such as pushing builds to a registry and log drains, is listed in the plan.
- **Files:** a text file can be opened to read when the volume or container is not writable (a deploy is running, or file changes are not enabled on the server).
- **Log drains:** a drain limited to one service of a compose stack adopted in place now ships that service's lines.
- **Known vulnerabilities in your images (new, off by default).** *Settings → Image vulnerability scan* lets the owner turn on a scan of the images your apps run. The hub downloads the public advisory lists for Debian and Alpine from osv.dev and compares them with the packages of each running image on your own hub: no image, package name or app name leaves it. An app shows its issues by severity with the version that fixes them, Fleet lists the apps with critical and high ones. An image of another distribution, or one that cannot be read, says so instead of looking clean. Language packages (npm, PyPI) are not checked yet. The upgrade adds four tables.
- **Deployment logs with `read:logs`.** An API or MCP token no longer needs `read:secrets` to read deployments and their logs. With `read:logs` alone the known secret values of the app, and values given to secret-looking names, are replaced in every text of the answer; if they cannot be collected, no log is returned. Deploy, rollback and cancel answer in the same way. MCP gets `get_deployment_log`.
- **Disk cleanup shows what it would remove first**, with the space it expects to free, and can be set to *ask first* per server: the schedule and the disk trigger then only prepare the list, and someone approves or dismisses it. The upgrade adds two columns to the server table.
- **Server page:** an icon on every fact, IPv4 and IPv6 badges on the addresses, whether the agent is up to date, and services and containers as cards with their technology's logo, stopped ones first. The PHP-FPM versions of a server are one card that opens.
- **SVG icons** can be chosen for a team, project, app or database. The browser checks the file and turns it into a PNG; the hub still stores PNG only.
- **Apps whose server is moving off Coolify are marked** in the applications list, and so is the server's page.
- **Coolify's own error page moves with the server.** When Coolify showed its custom page for unknown hosts, an in-place takeover now carries it and Tugra serves it with the same 503; if it cannot be read, the answer stays a plain 503 and the plan says so.
- **Move off Coolify, finished:** the last step is done once the Coolify host is removed from Tugra, a short summary shows what was moved, and *Open the checklist* on a server goes to that server's row. The folders Coolify leaves under `/data/coolify` can be removed by the team owner, only after an encrypted archive of them was stored in an S3 destination and read back the same. Docker volumes are never touched. Needs an updated agent on that server.
- **Contabo servers: snapshots and firewalls.** List, create, delete and roll back snapshots, and assign or unassign a firewall of the account, from the server's provider card. Rolling back asks for the server's name; a firewall that could cut SSH or the agent needs an extra confirmation. The plans a server could move to are listed with their price; upgrading itself stays in Contabo's panel.
- **The same live progress in more places:** agent updates and team moves of many servers, server scans, disk cleanup, database, volume and object storage backups and restores, and imports show one progress view with the time so far, and the time left when it can be told. A bulk command can be followed again after its window was closed, and the Audit Log page lists your recent fleet runs.
- **Faster service preview in a Coolify import** through the server's agent: it no longer reads the whole Coolify database again for every choice.
- **Databases list:** sort by name, status or creation date; the choice is remembered in this browser, as it now is for projects.
- **Container files, logs and terminal** reach every container of a compose app, also a stack adopted under its own project name and a service with its own `container_name:`. A container is accepted by its compose project; file access to those containers needs an updated agent.
- **Domains, certificates and labels from the CLI and MCP.** `tugra apps extra-domains`, `tugra apps service-domains` and `tugra apps cert` manage extra hostnames, compose service hostnames and an app's own certificate (read from files, the key is never printed). MCP gets `set_app_extra_domains`, `list_app_service_domains`, `set_app_service_domains`, `get_app_labels` and `set_app_labels`; a change keeps every entry it does not name.
- **The installer takes `--channel stable|beta|auto`** to set the release channel (the same value as Settings → Updates). It is written once by the run that names it, so a later choice in the panel stays. A fresh one-line install with `--channel stable` installs the newest stable release, and stops while none is published.
- **Log drains reach Amazon CloudWatch Logs** (or a compatible service): region, log group and an access key; the group must exist, streams are created per server and container.
- **HTTP, Loki, Datadog and OTLP log drains take custom request headers**, such as an API key or a dataset. Values are stored encrypted and never shown again. Both need the server's agent to be updated.
- **Dockerfile without Git:** create an app from a pasted Dockerfile (*New resource*, or `POST /apps` with `source: "GIT"` and `inlineDockerfile`), edit it, deploy and roll back with no repository. The build starts in an empty directory, so only `COPY --from` and `ADD <url>` bring files in. The Coolify import carries these apps instead of skipping them.
- **Compose apps from Git find their file.** With no compose path set, a repository that has `compose.yaml`, `compose.yml` or `docker-compose.yaml` now deploys (`docker-compose.yml` still wins when it exists). The deploy log, the source settings and the compose preview say which file was used; a path you set yourself is used exactly as given.
- **The file manager shows owner, group and permissions** of each entry (in the row on a wide screen, under *Details* in the row menu otherwise) and the current owner in the permissions dialog. Volumes show numeric ids; container files also show names when Docker reports them. Needs the updated agent; an older one shows no owner.
- **A whole Vault path can be bound to an app** (*External secrets > Whole path*, `wholePath` on `POST /apps/{id}/secret-refs`): every field of the KV v2 secret becomes a variable at each deploy, with an optional name prefix, and the field names can be checked first. A single binding wins over a path for the same name; a field that cannot be injected fails the deploy. The upgrade adds one database column; an older hub after a rollback fails the deploy of an app with such a binding until it is removed.
- **Compose containers with their own name count for their app.** A service with `container_name:`, or one added to a stack adopted in place, now shows in the app's health, metrics, crash history and crash alerts, and a stack named `shop` no longer takes in the containers of `shop-admin`. Metrics of such a container are shown from the first health check after this update; its stored log history also needs the updated agent.
- **Changing permissions in the file manager** keeps an entry's setuid, setgid and sticky bits, so a shared `2775` folder stays shared; the dialog names them and can remove them. In the API a 3 or 4 digit mode keeps them and `00755` (five digits) removes them, none can be added, and the live container view now reports them in `mode`.
- **Values with `$`, ` #` or quotes in `.env`** (a DNS token, a password set by hand) now reach the containers unchanged: the installer quotes what Docker Compose would otherwise rewrite, and the scripts read quoted lines as Compose does. Lines of an existing install are not changed.
- **SFTP backup destinations:** database, volume and hub backups to a directory on any SSH server, with a password or a private key (ed25519 or ECDSA; RSA only where the server still accepts ssh-rsa) and the server's host key pinned. Add one on the Backup storage page: read the server's host key, compare it on the server and confirm it before saving. Point-in-time recovery, export links, object backups and project moves still need S3 (or the server's disk, where they allowed it). An older hub after a rollback cannot read such a destination: remove it before rolling back.
- **A stopped or lost SFTP backup leaves no half-written file:** Tugra removes that run's own `.part` from your server, right away or at the next backup if the server could not be reached then.
- **Deploy only when the checks pass.** An app connected through a GitHub App can hold each push until every GitHub check of its commit has passed, and then deploys exactly that commit (off by default, in the app's webhook settings, or `PUT /apps/{id}/deploy-checks`). A push with a failed check, or with none, is not deployed, and the app says why; a re-run that passes deploys it. A GitHub App made before this version needs the *Checks* read permission first.
- **A deployment shows where its time went:** building the image, and starting the new version and switching to it, next to the queue and the total.
- **Infisical as a secret store:** connect Infisical, cloud or self-hosted, with a machine identity and bind one secret or a whole folder to an app, next to HashiCorp Vault. Values are read at each deploy and never stored.
- **The nightly update can restart the server when an update needs it.** It is off by default and turned on per server by typing its name. The restart is scheduled about five minutes after a successful nightly update, at most once a week, waits for running work such as a deploy or a backup, can be cancelled, and is checked afterwards like any other.
- **Projects as cards:** the Projects page can be shown as rows or cards, and each project says whether everything in it runs, runs in part or has failed.
- **Other panels on a server:** the Servers and Fleet lists and the server page show the logo and name of another panel the last server scan found there: Coolify, Dokploy, CloudPanel, cPanel, Plesk, DirectAdmin or HestiaCP.
- **Passkeys:** add a passkey under *Settings > Security* and sign in with a fingerprint, a face or a device PIN instead of password and 2FA code. Adding one asks for the password (and the 2FA code when 2FA is on) and is told by email. A passkey works on the panel address it was made on, which must be a domain name over https.
- **Server lists show the operating system and the provider** as small icons (Servers, Fleet and the dashboard), and the dashboard's *Hottest containers* shows each app's and database's own icon.
- **Contabo servers can be switched on and off from Tugra.** Add your Contabo API login under Cloud providers and link a server to its Contabo machine: power on, shut down, hard reboot and power off then work even when the agent is offline. Tugra never orders or cancels a server there.
- **Migration uploads:** a dump or volume sent again right after its restore finished is no longer deleted with the first one.
- **Redis and KeyDB restores with the append-only file on** no longer fail now and then with "could not write the append-only file" although the file was written.
- **Keyboard shortcuts.** `g` then a letter opens a page (`g s` servers, `g a` apps, `g p` projects), `c` starts a new resource, `/` searches and `?` lists them all. They stay quiet while you type and can be switched off in that list.
- **Websites of a scanned server as cards:** each shows what it is built with and opens in a new tab; filter them by PHP version, app or static, and search by name.
- **Rollback images per server:** the cleanup settings of a server say how many old versions its apps keep (2 to 20, 5 when blank); an app's own number still wins.
- **Less Coolify where it does not belong:** the marks an import leaves (`imported`, `coolify`) no longer show up as tags or tag filters, the empty dashboard offers an import from another platform, and the Import page points to the Coolify checklist only when a team has a Coolify server.
- **Proxy files and the tunnel follow the agent:** while a server's agent is offline, its proxy configuration files can be read but not changed, and a Cloudflare Tunnel can be disconnected but not connected. Deleting a proxy file no longer drops it from the panel when it could not be removed from the server.
- **Erase a database's data** from its *Configuration* tab (`POST /databases/{id}/reset`): it starts empty with the same login, address and settings, after you type its name. Extra volumes are kept, backups stay until their retention removes them. Refused while point-in-time recovery is on, and while a backup, a restore, a move or a migration uses the database.
- **Move off Coolify:** a taken-over server where a check finds nothing of Coolify left counts as cleaned, and shutting Coolify down is not offered while it manages a server that is not matched to one in Tugra. A cleaned server's page shows the move as one line, with the details folded away.
- **Docker volumes of a server** are listed on its Containers tab with what uses each one, their sizes on request, and a way for the team's owner or admin to remove one nothing uses (its name is typed first). A volume that belongs to an app or database, or that another volume reads through a link, is kept.
- **Deleting a server says what is left:** when its VM at the provider or its Cloudflare Tunnel could not be removed, the dialog names it instead of closing as if all were gone.
- **A push to a preview is not lost** when a deploy of the same preview ends at that very moment: the two could block each other in the database, and the webhook was answered with an error.
- **An imported app or service whose password, IP list or login check could not be set** in Tugra, or could not be read from the source, lets no visitor in: its IP allow-list is 127.0.0.1 until you set the gate and take that address off. The cutover, the guided move and the in-place takeover do not send visitors to such an app and say why.
- **Two apps on one domain no longer share a preview address:** with the same pull request open in both (path prefixes, or the bare and the www name), the second preview gets the app's id in its name instead of the address the first one already answers on.
- **The guided move does not retry a refused switch forever:** a host that the check right before its DNS change keeps refusing for 10 minutes fails the step with the host's name and the reason. Its DNS is not changed, and a retry checks it again at once.
- **The health path of a move is used all the way:** the checks right before and after a host's DNS change ask the path the host was checked on, not `/`. An app that is only healthy on its health path could not be switched, or was reported as failed after the switch.
- **Taking over a Coolify server in place** holds an app whose proxy labels cannot be read and that has no access limit in Tugra.
- **Dokploy import: an app behind an access middleware arrives closed.** A Traefik middleware added to a domain in Dokploy is not carried. When its name says it limits visitors (an IP list, a login, a VPN), the app now lets no visitor in until you set a limit in Tugra or open it. The import plan says so. An app whose password moves along keeps that password and is not closed.
- **Moving an app to another server** names the volumes and server folders its custom Docker options mount and asks first: they are not copied. The app used to start with empty ones on the new server without a word.

## [0.1.0-beta.103] - 2026-12-24

- **Security: hardened how deploy scripts handle app settings; update recommended.**
- **Shared variables for a project or an environment.** Next to the team's own, a variable can apply to one project or to one environment of it. An app gets the team's, then its project's, then its environment's, and its own value always wins.
- **Previews:** a preview with no deploy for a set number of hours is removed, and the next push brings it back (off by default). A preview can also be limited to pull or merge requests that carry a chosen label: adding the label deploys it, removing it takes the preview down.
- **Deleting an environment asks first** and names the shared variables that go with it. Deleting a project or an environment that holds shared variables needs the `variables` permission.
- **Masked logs keep hiding a secret after it was changed or deleted**: in what the app prints until its next deploy, and in the lines the server keeps from before.
- **A guided migration's freeze and final copy pass on the first try again.** Since beta.18 a step checked its result against what it had read before it acted. The freeze failed at once (`step.post-gate-failed`) with the agent, with the Coolify API when every app was already stopped, and with a manual freeze where the migrator stops the source itself; the final copy failed after every wrap-up. Each time the run waited, with the source stopped, until Retry was pressed. Retry always went on with nothing lost; the cost was the longer downtime. A copy step that starts two object migrations at once now counts both, so neither is started more often than allowed.
- **A guided migration's freeze also stops a source container that keeps restarting**, and keeps watching the sources that were already stopped: if one is started again before the final copy, the check or the switch, the move stops. On the Coolify API path the frozen apps' auto-deploy is switched off for the move and back on when it is aborted, also when the hub restarted in between.
- **Before the databases are dumped, the migrator stops the apps that write to them**, and an app that ran during the dumps is never reported as copied.
- **Moving from Dokploy:** its variable references are resolved, the volumes of its Swarm services are copied, a self-hosted GitLab or Gitea keeps its address, a compose project reads its git source from its current provider, and the git submodules setting is carried over (compose apps fetch them too). The import preview flags Dokploy stacks and randomized compose names. A guided move can freeze a Dokploy source through its agent, and a mapped Swarm task is stopped through its service.
- **An import reads a build directory, Dockerfile path or static output folder written as `./app` or `app//api`** as the path the source panel uses, instead of refusing the app.
- **Swarm:** a service starts again on the node that holds its data, and an app whose data node is not recorded is not started away from it.
- **A PM2 move plan** counts the project and environment variables an app would inherit.
- **A preview is not left on the old server** when a move of its app starts while it is being created.
- **Team boundaries:** the importer reads servers and runs only in the teams of the person who asks, and a server that moves to another team no longer brings its former team's records with it.
- **On a hosted hub**, requests that customers cause (favicons, certificate and DNS checks, migration sources) go only to public addresses, and a team's admins see the audit entries of their team.
- **A migration's data copy** that is asked about in the instant it starts is reported as running; it could be taken for one that died and be started a second time.
- **The agent log names the real reason** a connection to the hub ended. A ping it could not send, or a message it could not read, was reported as "connection closed by hub".
- **Starting a migration's data copy twice at the same moment** starts it once. A second start that came while the first was still downloading the migrator used to start a second copy next to it; it now waits up to 30 seconds for the first and re-attaches to it, or says that another start is still under way.
- **Upgrade notes.** The audit log gets a team column and an index; the index covers only new, team-scoped entries, so on a hub with a large audit log the upgrade only reads the log once and writes nothing for the old entries. Deleting a project or environment that holds shared variables now needs the `variables` permission. Masked logs keep hiding a secret after it was changed or deleted; for an app started before the upgrade, from its next deploy. A guided move from Coolify through its API in which every app was already stopped now needs a live Coolify session at the final copy, the check and the switch, because Tugra checks there that none of them was started again. After a finished move those apps keep auto-deploy switched off in the old Coolify. Docker options saved before the upgrade that the stricter check refuses stop the app's next deploy, with the reason; the running version stays up until the options are changed. Before a deploy or a rollback starts an app that binds host folders, the server now checks where each folder really leads: one that reaches a system folder through a link, or sits inside a folder that another container can write, stops the deploy with the reason (see [Containers of tenant apps](docs/security.md#containers-of-tenant-apps)).

## [0.1.0-beta.102] - 2026-12-23

- **Deleting a converted compose app** also removes its containers' anonymous volumes; the volumes it kept from before the conversion stay.
- **Authenticated Origin Pulls:** an app's page says when its certificate setting still waits for a deploy, with *Apply now*, and warns when another app on the same hostname (another path) has a different setting, because the proxy then asks nobody for the certificate.
- **Taking a server's protection off asks first**, naming what reaches the server again.
- **Keeping the visitor's IP on a cluster's ingress** no longer rewrites the stored replica count (`PATCH /clusters/{id}/ingress` takes `replicas`, `clientIp`, or both).
- **The newest project move**, once finished, takes a note and the *Dealt with* mark like the earlier ones.
- **A guided dry run** no longer reports that it could not be started: it starts by itself.
- **A volume's backup and its restore no longer run at the same time.** The server itself holds the volume while the script runs (a file lock, also across a hub restart): a restore or an import while a backup copies it is refused before anything is stopped or changed, a manual backup during a restore is refused, and a scheduled one leaves that volume for its next run (after a hub restart it is recorded as failed, with the reason). Two backups of one volume may still overlap. The same holds for a compose service's database dump and its restore.
- **Object migration:** a bucket whose content sample read nothing is no longer verified, unless the source bucket is known to be empty. When every object of a bucket is over 256 MB, the first 64 MB of a few of them are compared.
- **Converting an adopted compose stack** (still off unless `ADOPT_CONVERT_ENABLED`): Tugra's copy cannot be deployed, started or moved while the old project may still run, also after a hub restart; a failed conversion starts the old project again only when Tugra's containers are known to be gone, and says so when they are not or when it did not start.
- **A migration's data copy** that ends just as Tugra asks for its state is reported as finished; it could be taken for one that died and be started a second time.
- **OIDC single sign-on is free.** The instance owner can connect one OIDC identity provider (Okta, Entra ID, Keycloak, Auth0, …) under *Settings* on the Community edition; it needed Pro before. An instance that still has a complete, enabled OIDC setup from an earlier Pro license offers it on the login page again after the upgrade.
- **OIDC sign-in is tied to the browser that started it**, as GitHub sign-in already is, and an email address nobody vouches for is refused: the provider has to mark it as verified, or its domain has to be on the allowed list (Entra ID never sends that mark, so list its domains). A failed single sign-on no longer shows the GitHub message.
- **The OIDC sign-in button reaches the hub.** Its start and callback addresses answered 404 because they were served under `/api/v1`, while the panel and the provider call `/auth/oidc` and `/auth/oidc/callback`. The callback now lands on the origin the panel is opened at, as GitHub's does, so it also works when web and hub have separate addresses. The SSO settings now show the redirect URI to register at the provider, and `GET /instance/oidc` returns it as `redirectUri`.
- **OIDC sign-in uses PKCE** (S256), so providers that require it work; it is sent to every provider.
- **Signing in with GitHub or OIDC finds the existing account when only the letter case of the email differs.** It used to open a second, empty account. Registering, or changing to, an address that another account already uses in a different letter case is refused.

## [0.1.0-beta.101] - 2026-12-22

- **Apps Tugra builds get 30 minutes to deploy** when no deploy timeout is set (it was 5). A push that builds several apps on one server at once no longer cuts them off mid-build; apps that only pull an image keep 5 minutes.
- **The instance owner can allow an app's own `traefik.*` labels.** A new owner-only setting of an app (*Allow this app's own traefik.\* labels*, `PUT /apps/{id}/allow-proxy-labels`, session only, audited) lets that app's Docker options (`--label traefik.…`) and compose file carry `traefik.*` labels, for routing Tugra's own settings do not cover. Such a label can route any hostname on the shared proxy, which is why it stays refused for everyone else and is separate from the privileged switch. `tugra.*` and `com.docker.*` labels stay refused. Turning it off clears stored Docker options that need it; a clone does not inherit it.
- **Object backups** find a MinIO server that names its own entrypoint, and back up a stack's one MinIO server rather than a bucket-setup container on the same image.
- **`TUGRA_PROXY_CIDR`** stays in the panel after an app's domain is removed, so it can be turned off.
- **Swarm apps refuse extra ports**, which a swarm service never published: setting them is refused, an app that has them is not moved to a cluster until they are removed, and the panel shows the card on a swarm app only to clear stored ones.
- **Deleting a converted compose app** removes the volumes the stack created itself again; the volumes it kept from before the conversion stay on the server, as before.
- **Restoring a database dump** says the dump was loaded; a volume whose name starts with `dump-` is no longer taken for a dump.
- **The missing-backup alert** also watches the compose volumes the owner chose and the database dumps, as the backups cover them.
- **Stop-copy-start backups:** a backup starts the containers an interrupted run left stopped also after the setting was turned off, and never touches the marker of another volume whose name starts with the same text.
- **Stored log search** returns the newest matching lines when there are more than fit in one answer (it used to return older ones).
- **Masked logs** (`read:logs`) also hide a secret of several lines, such as a key file, line by line.
- **A database dump that writes nothing** fails its backup instead of being recorded as a successful one.
- **Restoring a volume** stops the app's containers that use it while it is overwritten and starts them again afterwards (the backup is downloaded first, with the app still running).

- **Upgrade notes (what changes for existing installs).** The upgrade adds one database column (an app's traefik-label grant, off) and rewrites no existing row; no app is restarted by the upgrade.
  - *Deploys.* An app Tugra builds with no deploy timeout of its own now gets 30 minutes instead of 5; set one on the app to keep a shorter limit.
  - *Restores.* Restoring a volume now stops the app's containers that use it for the overwrite, a short downtime; on a swarm app they keep running as before.
  - *Swarm apps.* Extra ports on a swarm app (never published there) can no longer be set, and an app that has them is not moved to a cluster until they are removed.
  - *Agents.* No agent change in this release.


## [0.1.0-beta.100] - 2026-12-21

- **beta.99 was not published.** Its release stopped on a test that depended on the speed of the build machine; everything in it ships here.
- **Templates:** MinIO, and Ente, Formbricks and Penpot with S3, install again (Docker Hub no longer publishes the MinIO image they used).
- **A `delete` token scope** for deleting apps, databases, backups, monitors and scheduled tasks without `admin`.
- **`TUGRA_PROXY_CIDR`:** the proxy's address for an app's trusted-proxy setting, on request.
- **The updater checks the release's signed image digests** before it installs anything.

- **Agents run fixed operations from their own catalog.** Cleanup, image removal, proxy and app start/stop, OS update checks and server scans are named operations the agent builds itself; the hub sends a signed name and arguments, not a script.
- **Authenticated Origin Pulls on the Cloudflare lock,** with Cloudflare's certificate or your own.
- **Consistent volume backups:** stop the app for the copy and start it again, whatever happens to the backup.
- **Compose apps:** pick the named volumes to back up, add database dumps, and convert an adopted stack into a Tugra compose app (off by default).
- **"Not deployed yet"** on an app whose settings changed since its running version was deployed.
- **Server care:** a daily OS update check, a nightly update window with an optional reboot, per-server cleanup limits, and protection from fleet-wide operations.
- **Extra ports** on one host address, and port ranges.
- **A `read:logs` token scope:** an app's logs with its secret values hidden.
- **Installer:** checks a release's signature before it runs, installs Docker at fixed versions, adds `--uninstall`, and uses a stronger first-run setup code.
- **Object storage moves** keep object lock and check a sample of object contents.

- **Upgrade notes (what changes for existing installs).** The upgrade adds database columns and one table and rewrites no existing row; no app is restarted by the upgrade.
  - *Agents.* This release has a new agent. Agents on beta.96 to beta.98 keep working: the hub falls back to the signed scripts they know. Updating agents is a separate step.
  - *Compose volume backups.* Nothing new is backed up until a volume is ticked in the app's volume backups card.
  - *Monitors.* An app's own monitor moves to its HTTP health check path when the hub starts. Apps behind a login or an allowlist keep the rule that counts any answer below 500.
  - *Deploys.* The first push after the upgrade deploys even when "skip unchanged pushes" is on, since the stored fingerprint predates this release.
  - *Updater.* An in-app update now checks the release's signed image digests; `TUGRA_RELEASE_CHECK=0` turns that off (see `docs/upgrade.md`).
  - *Host ports.* A port set in the panel starts as "This server only"; ports already saved keep their address.
  - *Going back to beta.98.* Possible. Turn off Authenticated Origin Pulls on every app first, or those apps stop answering until they are deployed again on beta.98.

<details><summary>All changes</summary>

- **Added: a `delete` token scope.** A personal access token with `delete` may delete apps, databases, backups, monitors and scheduled tasks without holding `admin`. Every other delete still needs `admin`. An OAuth (MCP) client is never granted it.
- **Added: `TUGRA_PROXY_CIDR` for an app, on request.** "Proxy address variable" in an app's domain options gives the container `TUGRA_PROXY_CIDR`: the proxy's address (`10.231.0.2/32`) on a server whose proxy network is on the fixed subnet, else the private ranges. Use it as the app's trusted proxy (Laravel `TRUSTED_PROXIES`, Express `trust proxy`). Off by default; single-container apps; a variable of the same name you set yourself wins.
- **Changed: a host port set in the panel starts as "This server only".** In the new resource form and when adding an extra port, the port is bound to `127.0.0.1` unless you untick it. The API and the CLI keep their default (every address), and a saved port does not change.
- **Fixed: the MinIO template, and the Ente, Formbricks and Penpot templates with S3, install again.** MinIO no longer publishes `minio/minio` or `minio/mc` (Docker Hub refuses the pull), so these templates stopped at their first pull. They now run `ghcr.io/coollabsio/minio:RELEASE.2025-10-15T17-29-55Z`, a MinIO build that also carries `mc` and a shell for the templates' one-shot bucket setup; the template import rewrites those image names the same way, and object backups do not offer such a setup service (it replaces the image's entrypoint) as a MinIO server to back up. Apps installed earlier keep their own compose file.
- **Added: release images say which commit they are.** Every image now carries the OCI `org.opencontainers.image.revision` (the commit) and `org.opencontainers.image.created` (that commit's own time, so a re-run of a release stamps the same value) labels next to `version`.
- **Added: object backups for Mahzen.** An app that runs Mahzen (`ghcr.io/simeraycom/mahzen`, from any registry) in place of MinIO is offered object backups like a MinIO app: its `MAHZEN_ROOT_USER` / `MAHZEN_ROOT_PASSWORD` are read first, then the MinIO names it also accepts, so a MinIO environment carried over unchanged keeps working.
- **Changed: container actions and the server reboot run from the agent's own operation catalog.** Listing a server's containers, starting, stopping, restarting or removing one, reading the running host services around an OS update, and the reboot (its check and its start) are now named operations on a new agent instead of signed scripts; an older agent keeps getting the script, with the same bytes. The agent also refuses by itself to touch a container of Tugra's own stack (`tugra-…`) or to remove an app's or a database's container this way; until now only the hub checked that.
- **Changed: the updater checks the release's signature itself before it installs images.** Until now the hub verified the signed release manifest and the updater believed the image digests in the job the hub queued in Redis, so whoever could write to that queue could choose the image that runs next to the Docker socket. The updater now downloads the signed metadata (`versions.json`, or the release's `RELEASE.json` when a newer release is out already), verifies it with the publisher key and pins the hub, web, agent and updater images to the digests in it. A job that names another digest, a version the publisher never signed, a bad signature or metadata that cannot be downloaded refuses the update with nothing changed. A job without digests is now pinned too instead of following the tag, and the updater's own image is pulled by digest; an agent or updater image the signed entry does not name is left as it is instead of being pulled by tag. The updater container needs outbound access to the manifest's address, which must be `https://`, and a compose file without the digest variables now needs `git pull && ./scripts/install.sh` once. A manifest of your own that names no image digests keeps updating by tag, with a warning in the updater's log. `TUGRA_RELEASE_CHECK=0` in `.env` turns the check off.
- **Changed: icons load once.** An app, project, team or database icon requested with its current version (the address the panel uses) may now be kept by the browser for a year, because a new icon gets a new address. Before, lists asked for every icon again after a minute. Any other request still gets a one-minute lifetime.
- **Added: choose the fleet table's columns.** A "Columns" menu on the fleet page hides or shows the trend, network, temperature, GPU, battery, uptime, agent and cluster columns. The server and its CPU, memory and disk always show. The choice is remembered in the browser. Above the table, "Down now" lists the enabled monitors that are down at this moment (in the team the page is scoped to), each linked to its monitor.
- **Changed: a server whose agent is offline no longer offers actions only the agent can carry out.** Checking for OS updates, updating the agent, opening the host shell, starting, stopping or reading the proxy, running a cleanup, rebooting (now or scheduled), and starting, stopping or removing containers are disabled, and each place says why. The container list is labelled as the last one the agent reported. The nightly update window and cancelling a scheduled reboot are the hub's own and stay available.
- **Added: "Not deployed yet" on an app whose settings changed since its running version was deployed.** The hub renders the spec a deploy would dispatch now and compares it with the one the serving deployment recorded (`GET /apps/{id}/pending-changes`: `same`, `changed` or `unknown`; only a state, never what changed). It says `unknown`, and the badge stays hidden, for apps where that comparison is not reliable: linked databases or external secrets, previews, cluster apps, apps that are not running, and deployments from before the record existed.
- **Fixed: an object storage move no longer copies a bucket under object lock as if it were a plain one.** The preflight reads each source bucket's object lock (WORM retention). A locked bucket is named as a blocker, and a run with it selected is refused, because the copy would land in a bucket without the lock and its retention would be lost. Leave it out of the move, or copy it into a bucket created with object lock.
- **Fixed: a project move resumed after a hub restart no longer shows a frozen byte count or image progress.** The item's line kept the last count it had before the restart until the move ended; it now shows only what the running step reports.
- **Added: the server scan asks the server's own address for its domains, the way a visitor that skips Cloudflare would.** For every app locked to Cloudflare, and every domain whose DNS points only at Cloudflare, the hub (which is not a Cloudflare address) connects to the server's public IPv4 on 443 with the domain and reads the status. A locked app must refuse it (403) or not answer; a domain that answers is listed on the scan as "answers without Cloudflare", with the fix (redeploy so the lock applies, or turn on "Only through Cloudflare"). Nothing on the server changes; at most 30 domains are asked per scan, and the rest are counted. The scan report gains `origin`.
- **Fixed: an in-place takeover's checks through the box's own port 443 count only when Tugra's proxy answered them.** After the proxy swap, each look at the domains through the box's :443 first confirms that Tugra's running proxy holds the port and confirms it again after the last domain. If Coolify's proxy (or anything else) holds it before or after, none of that look's answers counts as healthy and the check is inconclusive instead of a pass.
- **Fixed: an in-place takeover no longer drops a Coolify service's TCP or UDP routes without a word.** A service container that Coolify's proxy also forwards TCP or UDP traffic to (a `traefik.tcp.routers.*` or `traefik.udp.routers.*` label, such as a database reached by SNI) is shown as routed in a way Tugra cannot serve the same way, and is left out of the takeover, as other unsupported routes are. Before, only its HTTP routes were read and the TCP route stopped working after the proxy swap. The same holds for a Coolify application whose container carries such a custom label: it is left out with "app_route_unsupported".
- **Changed: the server cleanup runs from the agent's own operation catalog.** A new agent knows a closed list of operations (protocol v3 `op` frames, signed like commands): the hub names the operation and its arguments, and the agent builds the script itself, refusing an unknown operation or an argument outside its rule before anything runs. The server cleanup (`cleanup.prune`) the removal of an app's old image tags (`images.remove`) the disk usage read (`docker.disk-usage`) and the host journal trim (`host.journal-vacuum`, run in the host's namespaces) are the first, so the whole server cleanup runs from the catalog, and so do the OS update check (`patch.check`) and the OS update itself (`patch.apply`: all, all but the container engine, one package or one phased package; the agent fills its own copy of the hub's script templates, checked byte for byte, and is used only while that copy is exactly what the hub's builders make now), as do the proxy's status, stop, restart and logs a classic app's start, stop and restart, the build cache prune after an app is deleted the running-container count of the update health gate, and the read-only server scans, GPU probe and reboot reads (carried as the hub makes them and used only while the agent's copy is current); their scripts are byte-for-byte the ones the hub sent before (both builders are held to the same golden cases). An older agent still gets the signed script.
- **Added: a nightly update window per server (opt-in).** On a server's Updates tab, "Install updates every night at" (the server's own time zone; `PUT /servers/{id}/updates/window`) installs the updates the daily check found, at that hour, with the apps kept running: the container engine is left out, host services that stop are started again, and the server is never rebooted. Off for every server until its owner turns it on; a protected server is left alone. Each run is audited as the system's and checked again after.
- **Added: consistent volume backups by stopping the app for the copy.** An app's volume backups can stop the containers that use a volume while it is copied, and start them again right after, even when the copy fails (`quiesce: "stop"` on the volume backup settings; off by default). A live copy can catch a file half-written; this one cannot, at the cost of the app not answering during the copy. Database dumps are not affected.
- **Added (off by default): converting an adopted compose stack into a Tugra compose app.** With `ADOPT_CONVERT_ENABLED=true`, `POST /apps/{id}/adopt-conversion` (the app's name typed, deploy scope) reads the project's files and values on its server, and stops before changing anything when something stands in the way: a blocker, two values for one key, or what the deploy's compose policy would refuse. Otherwise it records the converted file, keeping every volume by its real name, and moves the values into the app's encrypted environment. It then stops the old project without removing its volumes and deploys the app under Tugra on the same volumes. If the deploy fails, the project runs again from its own files. `POST /apps/{id}/adopt-conversion/undo` puts the adopted project back. The flag stays off until the conversion has passed its acceptance run with real data.
- **Added: a daily OS update check per server.** The hub checks each online server for OS updates once a day (a few servers per half hour, oldest check first, read-only: nothing is installed; a protected server is left alone) and keeps the result of every check, manual and fleet ones included: when, how many updates, how many of them security updates, a pending reboot, or why the check could not tell. The server's Updates tab shows it until a fresh check answers, and the server view carries it as `patchCheck`.
- **Added: extra ports on one host address, and port ranges.** An extra published port can be bound to one address of the server (`hostIp`, IPv4 or IPv6: a private, VPN or Tailscale address; never `0.0.0.0` or `::`) instead of every address, and can publish a range (`hostPortEnd`, up to 1000 ports, the container ports following on). Overlapping ranges are refused, and a move reserves every port of a range on the target. Rows saved before stay exactly as they were.
- **Added: a preview of turning an adopted compose project into a Tugra compose app.** `POST /apps/{id}/adopt-conversion-preview` (read:secrets, apps:config) reads the project's files on its server through `docker compose config --no-interpolate`, in a helper with no network and no Docker socket and with the project mounted read-only. It returns the resolved file with literal values redacted, and what a conversion would do: keep the same volumes and networks by name, list the bind mounts, carry the variables and env files the files use, and name what blocks it (a service built from a host directory). Nothing on the server or in the hub changes. This is the first step of the conversion; the conversion itself comes next.
- **Added: a note and a "dealt with" mark on each project move.** In a project's move history, the owner can write a note on a move (what was checked, what is left) and mark a finished move (completed, rolled back or failed) as dealt with (`PATCH /project-moves/{id}` with `note` and `complete`). The move itself is unchanged; the audit log records that the note changed, never its text.
- **Added: Authenticated Origin Pulls with your own certificate.** With "Require Cloudflare's certificate" on, an app can trust the client certificate you uploaded to Cloudflare for the zone (or its CA) instead of Cloudflare's shared one (`cloudflareAopCa`, PEM certificates only). Only your own Cloudflare zone then reaches the app: requests through another Cloudflare account are refused during the TLS handshake. Empty keeps Cloudflare's certificate; applies on the next deploy.
- **Changed: an in-place takeover no longer runs a server out of memory during its test.** Before Tugra starts its copy of an app next to Coolify's container, it reads the server's free memory and what Coolify's container uses now. A copy (an app, or a Coolify service with all its containers) that would leave less than 256 MiB free (or 5% of the server's memory) is switched instead of tested alongside: it starts when Coolify's container stops and is checked right after the switch, and its row says why. A server whose memory cannot be read is tested as before.
- **Added: Authenticated Origin Pulls on the Cloudflare lock.** With "Only through Cloudflare" on, an app can also "Require Cloudflare's certificate" (`PUT /apps/{id}/domain-options` with `cloudflareAop: true`): its HTTPS routers then refuse, during the TLS handshake, any connection that does not present the client certificate Cloudflare sends to origins (Cloudflare's origin-pull CA, pinned in the source). Turn Authenticated Origin Pulls on for the zone in Cloudflare first. It is Cloudflare's shared zone-level certificate: it proves the connection comes through Cloudflare, not through the owner's account. Off for every existing app; refused without the lock, turned off with it; applies on the next deploy.
- **Added: reboot in the same window as an OS update.** The server's Updates tab has "Reboot when the update is done": after the server's name is typed, "Update all" reboots the server as soon as the update succeeds, through the existing reboot flow (`POST /servers/{id}/updates/apply` with `rebootAfter: { confirmName }`). A wrong name refuses the request before anything runs, a failed update does not reboot, and a reboot the flow refuses (a deploy running, a busy package manager) is reported while the update result stands.
- **Changed: a server's "What runs on this server" scan stays current by itself.** The hub refreshes a stored scan when a Coolify cleanup or retire finishes, and every 6 hours for an online server that has been scanned before (a few servers per pass; a server never scanned is left alone). These scans are the system's, audited with their reason. A server whose Coolify cleanup is done is no longer offered a Coolify read or move.
- **Fixed: a visitor-traffic window could be lost when the hub connection dropped.** A window whose send failed was thrown away, because sending it again might have counted it twice. The hub now tells the agent that it counts each traffic window id once (a receipt per server and window, kept two days), so the agent numbers its windows, keeps one that failed and sends it again after reconnecting; a second arrival adds nothing. An older hub never gets an id, and a window that may already have arrived is never sent to it again.
- **Added: a content check in object migration verification.** After the key-and-size diff, each bucket's verification now reads a random sample of up to 20 objects (each at most 256 MiB) on both sides and compares their sha256. A content mismatch marks the bucket as differing; an object that cannot be read leaves it unverified, never clean. The bucket shows how many objects were checked and how many differ (`sampleChecked`, `sampleMismatched`), and a migration run counts content mismatches among the different objects. Object keys never leave the host: only counts are reported.
- **Added: database dumps for compose apps.** A compose app's volume backups card can now add database dumps: for each database service, a dump command that runs in its running container (e.g. `pg_dumpall`), whose output is stored as a backup item (`dump-<service>`) with the same destination, encryption, retention and alerts as the volumes, and a restore command that gets the dump on its standard input. Templates for PostgreSQL, MySQL, MariaDB and MongoDB read the credentials from the container's own environment. Setting them (`PUT /apps/{id}/volume-backups/compose-dumps`) needs the deploy scope and both the backups and app-configuration rights; the audit records the services, never the commands.
- **Added: volume backups for a compose app's named volumes, volume by volume.** A compose app (Tugra's own or one adopted in place) had no volume backups: only a plain app's declared volumes were backed up. In the app's volume backups card each named volume now has "Back up this volume"; a ticked volume is backed up, restored and imported under its real Docker name (`<project>_<key>`, or the explicit `name:`), to the destination you chose, including S3. Nothing is backed up until a volume is ticked. An `external: true` volume belongs to something else and is never offered; bind mounts are not volumes. The compose volume view says which volumes are backed up (`backedUp`) and which can be (`backupable`).
- Changed: the agent is built with Go 1.26 (Go 1.25 is past its support window); `agent/go.mod`, CI and the agent image's build stage move together.
- **Added: third-party notices in every image.** The hub, web and agent images now carry `/usr/share/doc/tugra-<image>/THIRD_PARTY_NOTICES.md` (made at build time from the packages that image ships: 239, 31 and 6 Go modules at the time of writing), next to Tugra's LICENSE and NOTICE.
- Added: `scripts/third-party-notices.mjs` writes the third-party notices of one image from what that image ships (its production npm packages as `pnpm licenses list --prod --json` reports them, and the agent's Go modules): each package with its version, declared license and homepage, then every license and notice text the packages carry, each distinct text once. A package that declares no license and carries no license text stops it.
- **Fixed: a hub update is no longer held for ever by a Coolify takeover whose server cannot be read.** A takeover that handed the ports to Tugra and whose server has been unreadable for a day no longer counts as work in progress, so "Update now" is not blocked by it. While a certificate order of that takeover is open it still holds the update.
- **Added: a Source code link in the panel (AGPL-3.0 §13).** The sidebar footer links to the source tree of the running version (its tag), and the sign-in and public pages link to the repository next to "Powered by Tugra". Both stay when a white-labelled instance hides "Powered by Tugra".
- **Added: a permanent signed record of every release.** Each release now also publishes `releases/<version>/RELEASE.json` (+ `.sig`, the same publisher key) next to `versions.json`: its version, channel, commit, the four image digests and the digest of its signed host files list. `versions.json` keeps only each channel's newest release; this record keeps every one, so an older release can still be installed or imaged from signed data. The first record of a version is never overwritten.
- **Changed: the one-line installer checks a release before running it.** When `curl -fsSL https://tugra.io/install | sh` installs a release (the newest by default, or `TUGRA_REF=vX.Y.Z`), it now downloads that release's signed file list (`host/<version>/HOSTFILES`), checks its signature with the release key and checks every listed compose file and script in the checkout against it. A bad signature, a list for another version, a missing list or a file that differs stops the install before the installer runs as root. Branches and commits are not checked, as they have no signed list. Mirrors and forks set `TUGRA_HOSTFILES_URL` and `TUGRA_PUBLISHER_KEY`; `TUGRA_RELEASE_CHECK=0` turns the check off. The check needs OpenSSL 3 or newer; on an older OpenSSL the installer stops and says so.
- **Added: `install.sh --uninstall`.** It prints what it removes (the `tugra` compose stack, the `tugra-proxy` container, the `tugra-panel` network and `/etc/tugra`) and what it keeps (the stack's volumes and `.env`, every other container, including the apps and databases Tugra deployed, images and swap), then asks for a typed confirmation, or takes `--yes`; `--dry-run` only prints the plan. `--delete-data` also deletes the stack's volumes and `.env`, behind its own confirmation.
- **Changed: the installer installs Docker at fixed versions from Docker's own repository.** On Ubuntu 22.04, 24.04 and 26.04 and Debian 12 and 13 (amd64 and arm64), a host without Docker now gets Docker 29.10.2, containerd 2.4.3, Compose 5.8.1 and Buildx 0.39.1 from download.docker.com, after the repository's signing key is checked against its published fingerprint; a key that does not match stops the install. Other systems keep using `get.docker.com`, unless `TUGRA_DOCKER_PINNED_ONLY=1`. A host that already has Docker is not touched.
- **Changed: a stronger first-run setup code, gone once the owner exists.** A fresh install makes a 128-bit code (32 hex characters) instead of 8 characters; a code an existing install already has is kept. When the installer runs again and the hub says its owner account exists, it removes the code (and `SETUP_CODE_NOT_AFTER`) from `.env` without printing it. A hub that cannot be asked, or one still waiting for its owner, keeps the code.
- **Added: an end time for the first-run setup code.** When `.env` sets `SETUP_CODE_NOT_AFTER` (an ISO-8601 time), the code no longer claims the owner account after that time, even when it matches; the welcome form says so, and `GET /instance/status` has `setupCodeExpired`. A value that is not such a time stops the hub at start. Without it nothing changes. Once the owner exists the code no longer applies, as before.
- **Changed: the server scan lists every port a container publishes to the internet.** Besides databases, caches and admin panels, an app's own port published on every interface (other than 80 and 443) is now listed (`kind: "app"`, medium): it answers there without the proxy, its HTTPS or its Cloudflare lock. Fixed: for a port Docker publishes, the hint no longer says ufw can block it (Docker's own rules let it past); it points to the provider's firewall or a 127.0.0.1 binding.
- Changed: a migration campaign's page has its own address, `/import/runs/campaign/<id>`. Links in the older form (`?id=` and `?c=`) still open it.
- Added: a server whose agent is offline says so at the top of its page, with when the agent was last seen and that what needs the agent waits until it is back. When it has not been seen for a week, the note links to the Maintenance tab's "Delete server" card (for those who may change the server).
- Fixed: a monitor's recovery went to every channel when its outage alert had already been handed to all of them, so a channel the queue later gave up on, or one linked during the outage, was told about a recovery from an outage it never heard of. The monitor now remembers that outage alert, and its recovery goes only where that alert's delivery records say it arrived.
- **Added: the commit and branch in deploy notifications.** A deploy from git now names its branch and its commit (the short id and the first line of the message) in the success, failure and rollback notifications.
- Changed: the "Clean up Coolify" card on a server's page shows only where Coolify left a trace: Coolify runs or manages something there, the server is the Coolify host, the server scan sees Coolify's containers, or a cleanup is already on record. A server Coolify never touched no longer offers it.
- Fixed: after an in-place takeover of a Coolify service, every member was reported as running differently from Coolify's container because of the variables Coolify's deploy adds to each container itself (`COOLIFY_*`, `SERVICE_FQDN_*`, `SERVICE_URL_*`), which Tugra does not carry by design. Those are no longer named when only Coolify's container has them; a variable the compose file names, or one both containers set to different values, still is.
- Fixed: the MCP tool `fleet_health_rollup` left out every server that is in no cluster. It now has a `standalone` block (the servers' online, offline and pending counts and the apps on them), and the fleet totals include it.
- **Added: an image's journey in a project move.** While a project move carries an app's or a database's own image to the new server, its line shows the percentage (from the parts sent), the parts and bytes so far, the rate and about how long is left; once every part has arrived it says the image is being loaded on the target. The project move's item gains `progress.step: "image"` with `parts` and `startedAt`. Before anything stops, while each app's image is made for the commit it runs (built, or the running one picked up) and carried to the target, the app's line says so and how long it has taken, then shows that image's parts as above, instead of "waiting" for minutes (`progress.step: "build"`).
- **Added: a `read:logs` token scope.** A token with it reads an app's container logs and searches its stored logs (REST and the MCP tools `get_app_logs` and `search_app_logs`) with the app's known secret values shown as `••••`: its env, the team's shared variables, linked database URLs, build args and secrets, git and registry credentials, secret-store values, and the password of any URL and bearer tokens. Values shorter than 8 characters are not hidden. `read:secrets` still reads them as they are, and covers `read:logs`. Live log streams, downloads and build logs still need `read:secrets`. A refusal for a missing scope now names the scopes the route needs and the ones the token lacks (`requiredScopes`, `missingScopes`); the message is unchanged. An MCP client connected over OAuth can be given it too, by a member who may change the team's apps.
- **Added: a server's own cleanup limits.** The cleanup card on the Maintenance tab (and the cleanup config API, single and bulk) takes how much build cache to keep (GB, 10 by default) and how much systemd journal to keep (MB, 500 by default). Blank keeps the defaults.
- **Added: keep the visitor's IP address at a swarm's ingress.** A switch on the cluster page (`PATCH /clusters/{id}/ingress` with `clientIp`) runs one ingress on every ingress node with :80/:443 published on the node itself instead of through the routing mesh, so apps see the visitor's address. Turning it on or off restarts the ingress (a few seconds without answers); only the listed ingress nodes answer while it is on. Off for every cluster after the update.
- **Added: protect a server from fleet-wide operations.** A switch on the server's Maintenance tab (`PUT /servers/{id}/protection`) keeps it out of bulk commands, fleet OS updates, scheduled and disk-triggered cleanup, the "update all agents" actions and the automatic agent rollout; each reports it as protected. What you start on the server's own page still runs. Off for every server after the update.
- **Added: move secret-looking build arguments to Build secrets in one step.** On a Dockerfile build, the warning about build arguments that look like secrets has a button (`POST /apps/{id}/build-args/move-to-secrets`) that moves them in one write, so their values leave `--build-arg` and the image history. The Dockerfile has to read them with `RUN --mount=type=secret` from the next deploy; the confirmation says so. A key already stored as a build secret with another value is refused, not overwritten.
- **Added: back up and restore a database over MCP.** `create_backup` starts a backup now (write scope); `restore_backup` replaces a database's data with one of its backups (deploy scope) and runs only with the database's exact name typed back. The MCP server now has 87 tools.
- **Added: the earlier moves of a project.** Under the project's Move card every earlier move is listed with its date, the servers it went from and to, how it ended, and its report on demand; the newest stays the card above.
- **Changed: the monitor Tugra makes for an app asks the app's HTTP health check path.** When the app has one, the monitor checks `https://<domain><path>` and wants a 2xx or 3xx there (or the app's expected status), so a 404 on the health path is reported as down. Without a health path it still asks the site root, where any answer of the app below 500 counts. Existing monitors move to the health path when the hub starts; a status rule the owner set on one stays. An app behind basic auth, forward auth or an IP allowlist (the Cloudflare lock included) keeps the rule where any answer below 500 counts, since the proxy itself answers 401 or 403 there. A change of the app's domain or health check now updates the monitor in place, so its notification channels and settings are kept (it was deleted and made again).
- **Added: change a monitor's address.** `PUT /monitors/{id}` takes `target`, and the monitor page has an Address field. The monitor Tugra made for an app follows the app, so its address is changed through the app's health check.
- **Fixed: a deploy held its server's build slot until it ended.** A Dockerfile or static build now frees the slot as soon as its image is built, so the next queued build on that server starts while this deploy cuts over, soaks and checks its health. Other builders keep the slot until the deploy ends, as before.
- Fixed: a metric monitor that checks more often than the server reports counted the same sample as several good checks, so it could announce a recovery on one good reading. Each sample now counts once toward a recovery, and an older sample read out of order counts not at all.
- Fixed: adopting a running compose project whose files pass 64 KB together (a few files of up to 16 KB each) said the later files were missing. They are read from the live output now, and an output that did not arrive whole says so.
- **Added: a separate automatic-update choice for the agents.** Settings → Updates has "Agents on your servers": follow the hub's setting (as before), update them automatically one by one, or keep them as they are. `PATCH /instance/update` takes `agentAutoUpdate` (null follows the hub).
- **Changed: the automatic agent rollout stops at the first agent that does not take a release.** Until now an agent that did not come back was retried later and the rollout moved on to the next server after ten minutes (up to three tries a day). Now, when an agent reports that its update failed, or is not back on the new version ten minutes after it was sent, the rollout stops there and sends nothing to the other servers, and the server's team gets an "Agent rollout stopped" notification (once per server and release). It goes on by itself once that agent is on the release (update it from its page) or its server is protected from fleet-wide operations.
- **Fixed: an agent update that fails on the server is no longer silent.** The agent pulls the new image a second time when the first pull fails, writes the reason to its own log, and the hub records it: the update stops counting as running at once (it held the server for ten minutes), the automatic rollout moves on to the next agent, and the server page says at which step it failed and what Docker said.
- Fixed: the server scan called a port the host firewall blocks "listening on all interfaces". With ufw on and incoming traffic dropped by default, a port no allow rule covers is now shown as "Blocked by the firewall (ufw)" and is not counted as exposed. A port Docker publishes is still counted, since Docker's own rules pass ufw. Needs the updated agent.
- Fixed: the server scan called a port listening only on a private or Tailscale address (10.x, 172.16-31.x, 192.168.x, 100.64.x, fd00::/8) "listening on all interfaces". It is now shown as "Private network only" and is not counted as exposed. This needs the updated agent; a hub update goes first.
- Fixed: seeding certificates into a server's `acme.json` now checks the decoded file against the hub's digest before it replaces the store, and keeps the store it replaces as `acme.json.prev`. A payload that did not arrive whole leaves the store untouched.
- Changed: a compose deploy now says in its log which ports the file publishes on every address of the server, with the `127.0.0.1:` form that keeps each on the server. The deploy runs as before.
- Fixed: automatic DNS setup refused a server with no public IPv4 address. An IPv6-only server now gets AAAA records only (its existing A records are left alone), the records to create by hand are AAAA only, and the check says active once the AAAA records resolve.
- **Fixed: the stored logs of a compose project adopted in place were empty.** Its containers keep their own names, so the log store skipped them. The hub now tells the server's log store which projects are adopted, and the agent keeps their lines under the app (one log name per service), so the app's log history and search show them. Needs the updated agent.
- Changed: the proxy asks Let's Encrypt for EC384 keys (both the HTTP-01 and the DNS-01 resolver, single servers and swarms). A running proxy is not restarted for this: it keeps its current keys until it is recreated for another reason, and a new server starts with EC384.
- Fixed: `--name foo` in an app's Docker options was refused with a misleading "value \"\" is not a plain name". Every form of `--name` is now refused with its real reason: the container name is managed by Tugra.
- Added: an OS update check on an apt server now says how many of the upgradable packages are security updates (from a `-security` pocket); `securityCount` in the check result, null on dnf, yum and apk.
- Fixed: the 2FAuth and Firefly III templates trusted forwarded headers from any peer. Both publish their port on the server, so a visitor reaching that port directly could set their own address and scheme. They now trust only the private ranges Docker networks use. Apps already installed keep their settings.

</details>

## [0.1.0-beta.98] - 2026-12-18

- **Added: lock an app to Cloudflare.** "Only through Cloudflare" in an app's domain options makes the proxy refuse every request that does not come from Cloudflare's published ranges and removes the client-address headers a visitor could forge. The ranges live in a file the proxy watches, so a new list applies without restarting an app or the proxy. What the lock does not stop is written in `docs/security.md`.
- **Added: a fixed network and address for the ingress proxy on new servers.** The proxy's network gets a fixed subnet (`10.231.0.0/21`, the proxy at `10.231.0.2`) with room for about 1,000 routed containers, so an app can tell the proxy from its neighbours. An existing server keeps its network until the operator moves it with `POST /servers/:id/proxy/network/migrate`, which interrupts its routed apps for a few seconds. An app may no longer choose its own address on a Tugra network: `--ip` in the Docker options of an app with a domain, and `ipv4_address` on a Tugra network in any compose file, are refused with the reason.
- **Added: publish a port on the server itself only.** An app's host port and extra ports can be bound to `127.0.0.1`. The app page also names the ports a compose file opens on every address, since those are reached without passing the proxy.
- **Changed: a rolling deploy whose watch fails with no earlier version to return to is now marked failed.** It was recorded as a success. The container keeps running, the post-deploy hook does not run and the failure notice is sent.
- **Changed: an `Idempotency-Key` used again for a different deploy request is refused** with 422 `idempotency_key_reused`. The same request still returns its first deployment.
- **Changed: an app is no longer moved with an image whose CPU architecture cannot be read.** It is built again on the target; when it cannot be, the move is refused and says what to do. A move that needs a GPU is refused when the target's GPU report is older than ten minutes, with a button to detect again.
- **Fixed: deploys that arrive at the same moment.** Two webhooks could cancel each other's new deployment or exceed the queue limit, and a deployment taken over by another hub process could be marked failed.
- **Fixed: lost and repeated alerts.** An alert that could not be handed to a channel is tried again for that channel only, a recovery goes only where its outage alert was delivered, two workers no longer send the same delivery twice, and a channel that was switched off gets nothing more from the queue. A temperature sensor that stops reporting no longer closes its alert.
- Fixed: a rollout whose start could not be confirmed is tried again with the same key and a limit, and a baseline that could not be read is no longer taken as "none".
- Fixed: an object restore counts as done only when its result names the requested bucket and its counts agree; a point-in-time restore checks file names, not only their number.
- Fixed: a rightsizing suggestion must carry the whole measured load, and a smaller disk is refused before the server is shut down.
- Fixed: a health check that looks for a text in the response no longer passes when the transfer broke off.
- **Upgrade notes (what changes for existing installs).** The upgrade adds seven database columns and one index and rewrites no existing row; no app is restarted by the upgrade.
  - *Cloudflare lock and loopback ports.* Off for every app until an operator turns them on.
  - *Proxy network.* Existing servers keep their proxy network; only a server that has none yet gets the fixed one. Moving an existing server is a separate step (`POST /servers/:id/proxy/network/migrate`) that interrupts its routed apps for a few seconds.
  - *Fixed addresses.* An app that sets `--ip` (with a domain) or `ipv4_address` on a Tugra network is refused at its next deploy with the reason; the running version stays up.
  - *Deploys.* A rolling deploy whose watch fails with nothing to return to is now FAILED (its container keeps running), and a reused `Idempotency-Key` with a different request gets 422. Scripts that retry with the same key and the same request are not affected.
  - *Agents.* The agent is unchanged since beta.97; agents on beta.96 or beta.97 keep working.
  - *Going back to beta.97.* Possible, but beta.97 does not know the Cloudflare lock: turn the lock off on every app first, or a locked app stops answering at its next deploy there.

## [0.1.0-beta.97] - 2026-12-17

- **Security: raw sockets (`NET_RAW`) are dropped from every container that runs app code.** Docker gives containers the capability by default, and on a network shared with other apps and the ingress proxy it lets a process forge a source address or send ARP replies, so an app could pose as the proxy or as a neighbour's app. Classic apps and their deploy hooks, every compose service (and the hook run), swarm services and managed databases now run without it. Nothing is restarted by the upgrade: an app loses the capability on its next deploy, and every compose app gets a small Tugra override file then. Only the instance owner can give it back, per app, with the owner-only *Allow privileged host options and raw sockets* switch (`cap_add: [NET_RAW]` and `--cap-add NET_RAW` are refused for everybody else). A compose stack still adopted from Coolify is not rewritten, so it keeps `NET_RAW` until it is taken over. See [Containers of tenant apps](docs/security.md#containers-of-tenant-apps).
- **Security: names that belong to Tugra can no longer be taken by an app.** `tugra-` / `tugra_` names (the ingress proxy answers to `tugra-proxy`) are refused as a compose service name, hostname, link or network alias, and in the Docker options `--hostname`, `-h`, `--network-alias`, `--link`, `--name` and the `alias=` field of `--network`, which is now read the way Docker reads it (quotes, any case). `--network name=host` is judged as the host network. A reserved compose `container_name` is now refused like the other names (it was a warning an older app could carry through its grace window).
- **Security: names an app gives Docker must be plain ASCII.** Service, container and network names, hostnames, domain and search names, network aliases, links, extra-hosts hosts and label keys may only use ASCII letters, digits, `.`, `_` and `-` (label keys: printable ASCII), in compose files and in Docker options. Docker reads these names with Go's Unicode rules, which differ from JavaScript's outside ASCII, so a spelling such as `--network name=n,alİas=tugra-proxy` or an invisible U+0085 around `alias` registered the reserved `tugra-proxy` name past the check. Docker options also refuse control and invisible characters, unknown flag names and unknown `--network` keys. An existing app whose settings break the rule is not changed or restarted by the upgrade; its next deploy stops with a message naming the field, and the running version stays up.
- **Fixed: a compose app could not reach its managed database.** The documented way (declare `tugra-net` in the compose file) was refused by the deploy policy. Tugra now joins the stack's containers to the managed-database network itself after `up`, and the pre-deploy hook's one-off container (a migration) joins it for its run, including on the first deploy. The compose file never names the network; a service name is never answered on it.
- **Fixed: a git compose app whose rendered stack is larger than about 48 KB could not be deployed.** The agent cuts a finished command's output at 64 KB, and the rendered stack travels in it encoded, so a larger one arrived incomplete and was refused with "could not read the rendered compose". The hub now reads it from the command's live output, which is not cut, and still uses it only when its digest is the one computed on the server. Stacks up to 512 KB are taken; a larger one is refused with its size and the limit. When a stack cannot be read, the deployment log now says why: nothing was rendered, only part of it arrived (and how much), or it arrived damaged. The resolved-compose preview had the same limit and the same fix. Only the hub changes; agents do not need the update for this.
- Fixed: a finished save of an agent's endpoint list could briefly read as busy.
- **Fixed: a signed-in visitor of a sign-in page now lands on the dashboard.** Opening `/login` (or another sign-in page) with a live session used to show the form again; it now sends the visitor to the dashboard, or to a same-origin `?next=` target (one that leaves the origin is ignored).
- **Upgrade notes (what changes for existing installs).** Nothing is restarted and no data is migrated by the upgrade; each change takes hold at the next deploy of an app.
  - *Raw sockets.* An app that relied on `NET_RAW` (a custom `ping`/`traceroute`/`nmap` tool that needs a raw socket, a VPN or packet tool in a container) loses it at its next deploy. Plain `ping` keeps working (Docker's unprivileged ICMP default), and TCP and UDP are not affected. To give it back, the instance owner turns on *Allow privileged host options and raw sockets* for that app. A compose stack still adopted from Coolify is not rewritten and keeps `NET_RAW` until it is taken over.
  - *Names.* An app whose compose file or Docker options use a `tugra-` / `tugra_` name, a name outside plain ASCII (letters, digits, `.`, `_`, `-`), an unknown Docker flag or `--network` key, or a `container_name` in the reserved range is refused at its next deploy with a message that names the field; the running version stays up. A reserved `container_name` is now refused even inside an older app's 30-day grace window. An existing app that already breaks the rule is never changed or restarted by the upgrade.
  - *Empty names.* An empty `hostname:` or `domainname:` (or an empty `--hostname` value) is refused like any other name outside the grammar. Remove the key to get Docker's default.
  - *Compose + managed database.* A compose app no longer needs to declare `tugra-net` itself to reach its linked database; Tugra joins it after `up`.
  - *Agents.* The agent carries the endpoint-save fix; update agents after the hub as usual.

## [0.1.0-beta.96] - 2026-12-12

- **Fixed: a takeover whose Coolify is gone held the hub's update for ever.** A swapped Coolify takeover counted as work in flight until its certificates and checks were done, even when Coolify's proxy no longer exists on the server and Tugra's proxy holds the ports (for instance after Coolify was retired): the automatic update stayed on "held, in flight" for days. Such a takeover no longer holds its server, and one whose server cannot be read says so after 30 minutes instead of waiting silently. A takeover with a certificate order open (Coolify's certificate is off for about a minute) still counts as in flight.
- Tests: the loop-lag and write-fence reboot specs are stable on a loaded machine.

## [0.1.0-beta.95] - 2026-12-11

- beta.94 tag was not published (an unstable web test in the release run: a screen that settles after chained requests needed more than the 1 s default wait on a loaded runner). The tests now wait up to 5 s for a slow render; their assertions are unchanged.
- **Fixed: Docker builds never reused their cached steps.** The build guard gave every deploy its own cgroup, and BuildKit counts that in the cache key of each `RUN` step. Each app now has one stable build cgroup (a second build of the same app at the same time gets its own and builds without reuse), so installs are cached again. The memory cap and the out-of-memory detection are unchanged, and the memory history that sizes the next build is wider (30 builds) so a cached build does not make the next cold one look small.
- **Security: secret-looking build variables no longer end up in the image history.** They are passed as BuildKit secrets (Docker 28 or newer) instead of build arguments. A variable the Dockerfile uses outside `RUN` (`ENV`, `FROM`, `COPY`, ...), or gives a default, stays a build argument and the deploy log says which and why. A keyed digest of the secrets goes into the cache key, so a changed secret rebuilds and one app's secret-made layers are never reused by another. **Behaviour change:** the build copy of the Dockerfile now carries the Dockerfile's own `.dockerignore`, and a `Dockerfile.dockerignore` that is a symlink makes the build fail instead of being read. Images built by earlier releases still carry their build arguments; rotate those secrets.
- **Fixed: the update helper failed with "a container name or resource conflict".** An agent that updated itself lost its compose labels, so compose could not recreate it. The agent now keeps them, and the refresh moves an unlabelled agent aside (it keeps running) and puts it back if the recreate fails.
- **The deployment screen shows the total, queued and running time** separately, in the detail view and the list; the chart marker of a deploy now sits at the end of its run.

## [0.1.0-beta.93] - 2026-12-11

- beta.92 tag was not published (unstable tests in the release run).
- **Fixed: apps taken over from Coolify could not deploy.** beta.91 refused every network Coolify had made, so an app that still joins one (its database or search service) could no longer deploy. Such a network is used again when Tugra's own takeover record ties it to the app's project and only that project's containers are on it; it is checked again right before anything joins it. A network another project or team also uses is refused with the reason. A network Tugra made before network grants keeps working only while nothing of another project is on it.

## [0.1.0-beta.91] - 2026-12-10

- beta.90 tag was not published (CI image change).
- **Safer moves.** Optional short-outage app moves (the volumes are copied while the app runs, then only the proven changes after it stops), measured downtime per app, consistency checks on every database engine, and a probe before DNS is repointed that holds DNS and keeps the old container when the new server's proxy, not the app, answers.
- **Update agents right after the hub.** Deploys and database backups that carry credentials are refused on servers whose agent is older than this release, until that agent is updated.
- **Compose policy for new apps.** The compose safety policy is enforced for new apps; existing apps have a 30-day grace period.

## [0.1.0-beta.89] - 2026-12-06

- **Moving an app takes the image it runs, not a rebuild.** A project or app move now carries the exact image the app's container runs on the source (by image id) to the target; it builds only when nothing of the app runs there. A commit the branch no longer has (a rewritten history) no longer stops a move; when a build is still needed and its commit is gone, the move says so in words.
- **Move a project: a failed move keeps its form closed.** The failure stays on screen with one "Try again"; the start form opens only from it.

## [0.1.0-beta.88] - 2026-12-06

- **Fixed: every Redis restore failed, and with it every project move with a Redis.** A restore's transfer watcher kept the run's output open for up to 15 s after the script ended (the Redis restore replaced the trap that stopped it), so the agent cut the run with "WaitDelay expired". The watcher now leaves within a second of its script, whatever trap the script sets.
- **Move a project: a clear reason, the real step, and when to change DNS.** Before anything stops, the target is checked to reach the backup storage the data travels through; a database without one, or a target that cannot reach it, stops the move up front with the database and the address named. A failed step now says which item, which step and what it answered. Databases show their real step (creating the copy, backing up, restoring); after a rollback no item reads "Copying data". While moving, the screen asks to leave DNS alone; once verified, it says "Now repoint DNS".

## [0.1.0-beta.87] - 2026-12-05

- **Fixed: rolling back to a rollback, and images that lost their name.** A rollback to a deployment that was itself a rollback looked for an image named after that row and refused ("image not found locally"); it now runs the image that row recorded. Pruning old images never removes a name whose image a container still uses, and the server cleanup gives a Tugra container's image its name back when it went missing (the Docker 29 engine upgrade dropped the second name of some images). A rollback that is refused because its image is gone now says that nothing changed.

- **Log drains: OpenTelemetry (OTLP).** A drain can now send container logs as OTLP/HTTP JSON to an OpenTelemetry collector (and from there to OpenObserve or any OTLP backend), one resource per container carrying the app id, container and server. The agent masks credentials in every line before it leaves the server: Authorization and cookie headers, passwords, tokens, API keys, JWTs, passwords in URLs, and the container's own secret environment values.

- **Log download: the whole log, and "Since last deploy".** Download no longer stops at 2,000 lines: the hub streams the container's whole log for the chosen time range straight to the browser's download (a long one comes compressed as `.log.gz`), for apps, databases and host containers alike. An app's log view opens on "Since last deploy", which starts at its last successful deploy.

## [0.1.0-beta.86] - 2026-12-05

- Backups: a physical base backup holds the WAL it needs with a short-lived replication slot, so a long copy of a busy Postgres no longer fails with "requested WAL segment has already been removed"; the slot is dropped when the run ends, and a slot left by a killed run is dropped on the next one.
- Backups: a scheduled backup that fails is tried again after 10 and 30 minutes; one that comes due during a reboot, while the agent is away or just after the host came back waits and looks again instead of failing. The failure notice says when the next try is, and the recovery notice says it was retried.
- Notifications: a recovery (backups, restore drills) goes to every channel that gets the failure it closes, whatever the channel's severity floor.
- Backups: a failed run's saved output keeps the line that says why, instead of a progress meter's redraws.

## [0.1.0-beta.85] - 2026-12-05

- **Fixed: icon buttons shifted and the "Seal" label read as "Seali".** The new hover tooltip shared a class name with the info tip and pushed icon buttons 4 px to the side; it has its own class now. The info tip shows an info icon instead of a bare "i" that ran into its label.
- **A fleet OS update checks the host services it could have stopped.** Databases, web servers, PHP, caches and pm2 that were running before are checked after the update; one left stopped is started once, and one that stays down marks the server's line as failed (a staged engine update stops there).
- **Fleet "Run command" shows live progress and server names.** The same view as fleet updates: X of N, one line per server with its exit code and output, and the server's name instead of the start of its id.
- **Server cleanup keeps the build cache and the journal in check.** Besides cache older than 7 days, the build cache is now capped at 10 GB (a server that builds every day never had old cache, so it grew to 40-70 GB), and the system journal is rotated and trimmed to 500 MB on the host. The nightly cleanup and the fleet "Apply cleanup" both do it; app images kept for rollback are still never touched.
- **A fleet update that includes the container engine never runs everywhere at once.** It goes in order: one canary server, then groups of three where no two servers of the same project go together, and the hub's own server last. After each step the servers must be back (agent connected, containers running again) before the next starts; the first problem stops the run and the rest are left untouched. The confirmation and the progress view show this order.
## [0.1.0-beta.84] - 2026-12-05

- **A fleet update in "keep apps running" mode says what it left out.** When it ends, the window tells that the container engine was skipped on purpose and its updates are still pending, and how to install them (untick the option and apply again).
- **Fleet OS updates show live progress.** Checking or applying updates on many servers now shows "X of N", a progress bar, the time so far and one line per server (waiting, running, done, failed) with its result; the run keeps going in the hub if the window is closed, and reopening it shows the same run. A gateway timeout no longer shows as a raw "HTTP 524".
- **Fleet OS updates run as a background job.** `POST /fleet/updates/check/start` and `/fleet/updates/apply/start` answer at once with a job; `GET /fleet/jobs/:id` shows each server's line (pending, running, done, failed) and its result. A proxy timeout or a closed tab no longer cuts a long fleet update off.
- **Icon-only buttons say what they do on hover and on keyboard focus.** A small tooltip carries the same words as the button's accessible label.
- **The raw env editor checks every line as you type.** Line numbers, keys, values and comments in their own colours, and each problem underlined on its line with a short message: no `=`, an empty or invalid key, a key set twice, a quote never closed, and (as a warning) spaces kept around a key or value. Errors are counted next to "parsed" and keep Apply off.
- **A long image reference no longer spills over the app overview.** The source of an app is shortened in the middle (name and the end of its digest stay), the full value is in the tooltip, and a copy button sits beside it; the line under the app name does the same.
## [0.1.0-beta.83] - 2026-12-04

- **A slow page no longer takes a site down.** After a rolling deploy the live container keeps the proxy's load-balancer check; it now waits 15 seconds instead of 5, so a page that renders slowly is not marked down and answered with 503. An app with no HTTP health check no longer gets this check at all.
## [0.1.0-beta.82] - 2026-12-04

- **Nixpacks and Railpack builds work on a server that does not have the builder yet.** Their install scripts ignore the install folder given in the environment and stop with "BIN_DIR: unbound variable"; Tugra now passes the folder as a flag.
- **A server whose machine is gone can be removed.** When the machine was deleted at the provider or is unreachable for good, but still held copies of moved apps, deleting it used to be refused for ever (the copies can only be cleared on a running machine). Deleting an offline server now offers "The machine is already gone": the copies are forgotten with it (each one audited) and the server is removed. A move still running, or a server that is online, is still refused.
## [0.1.0-beta.81] - 2026-12-04

- **Yes/no options in API addresses read the same everywhere.** `?keepVolume=true` and `?keepVolume=1` (and `yes`/`on`) now mean the same on every endpoint; before, some read only `1` and some only `true`, so the other spelling quietly did the opposite.
- **A rolling deploy no longer leaves a live app behind a 503.** Whether the live container keeps the proxy's load-balancer check is now decided by a fresh look at the health path just before the switch, not by the first answer during boot; the code it saw is written to the deploy log.
- **A service removed from the server itself no longer holds a Coolify cleanup.** A Coolify service with no container and no volume left on the host has nothing to carry; the checklist shows it apart instead of as missing.
- **Hub restarts are told apart.** The hub records why it started: an update, a restart someone asked for, or an unexpected stop (a crash or an out-of-memory kill). Only unexpected stops raise the "needs a look" warning; updates and planned restarts show next to them.
- **Initials icons are quiet.** An app without an icon shows its initials on a neutral grey tile, so the real icons stand out in a list.
## [0.1.0-beta.80] - 2026-12-04

- **One container's history from the server.** `GET /servers/:id/metrics/containers?name=<container>&range=1h|24h|7d` returns that container's CPU, memory and network over time, for a dashboard that charts the containers of a server.
- **A service that mounts the Docker socket is kept, not missing.** Tugra never takes such a service over (the socket is root on the host); the Coolify cleanup checklist now shows it as kept running as it is, instead of holding the server back.
- **A backup records its size even when its run says a lot.** When a run's output is too long to carry the size line, the hub measures the stored backup instead.
- **Leave a notification channel out of a Coolify cleanup on purpose.** When a team uses another channel (Telegram instead of email, say), "Leave out on purpose" on the checklist settles that row; it shows as left out, and a re-check keeps it. Data rows (apps, databases, volumes, domains) can never be left out.
- **App icons appear at once.** An app without an icon of its own shows its initials on a colour of its own straight away; a site favicon, fetched by the hub, takes its place only once it has loaded. Before, the row waited on the favicon request, and on a slow or missing one the fallback came seconds later.

## [0.1.0-beta.79] - 2026-12-04

- **A finished backup is recorded as finished.** The stall watcher's timer no longer holds the run's output open after the script ends; the agent took that as an unfinished run and marked good backups and drills failed.
- **The cleanup checklist knows an in-place takeover kept the data.** A Coolify volume that a running Tugra container uses, directly or through its own volume name, counts as carried; it was listed as missing whenever the names differed.
- **A failed upload says why.** The object-storage client no longer writes its progress bar into the run's output, which buried the real error of a failed backup under thousands of progress lines.

## [0.1.0-beta.78] - 2026-12-04

- **A Postgres backup takes the whole cluster.** An app often keeps its data in a database of its own next to the one the image started with, and the backup of the named one alone was an empty "success". Every other database of the cluster is now dumped beside the main one, with the roles, and a restore loads them all.
- **The restore-verify drill catches an empty backup.** It compares the restored copy with the source, database by database (tables and rows); a copy that lacks what the source holds fails the drill. On MySQL and MariaDB it also fails when the server holds another schema the backup does not carry.
- **No secret on a command line.** The agent runs every script from a private file instead of as an argument, and gpg reads the backup passphrase from a file descriptor, so neither shows in the host's process list.
- **Apps and Databases are in the sidebar.** Both lists sit right under Projects, so a database's backups are one click away without knowing which project it belongs to.
- **A backup or restore runs as long as data moves.** A dump or restore no longer has a fixed time limit: a byte counter sits in the pipe, and only fifteen minutes without a single byte stops it (it says so in the log). A database of any size backs up and restores; a stuck one still fails instead of hanging.
## [0.1.0-beta.77] - 2026-12-04

- **A Coolify service's routing values no longer hold its cleanup.** The checklist counted Coolify's generated `SERVICE_FQDN_*` and `SERVICE_URL_*` as variables of a service, so every imported Meilisearch or Gotenberg looked like it had lost variables. Tugra routes a service by its own domains; those are left out of the count.

- **The Coolify cleanup checklist sees domains behind Cloudflare's proxy.** A name proxied by Cloudflare answers with Cloudflare's addresses, so the traffic row never counted it as moved and no server could be cleaned up. Such a name now counts as moved when Tugra serves it on the server's own address with a valid certificate and a request through Cloudflare reaches an origin (no 520-527).

- **Large databases back up.** A dump or restore of a database of several GB (dump, compress, encrypt, upload) gets an hour, like a base backup. It was cut off after five minutes, so the backup of a 3 GB Postgres failed every time and its restore-verify had nothing to check.

## [0.1.0-beta.76] - 2026-12-04

- **An app's custom network aliases come over from Coolify.** Coolify stores them as a JSON list (`["api.internal"]`), which the import read as no alias at all, so a takeover stopped at the cutover on an app other containers reach by such a name, and Coolify got its server back. They are read now and published on the Tugra container. An app imported before this release gets the names it lacks added the next time its server is taken over, and nothing else on its record changes; an app without custom aliases is not touched.

## [0.1.0-beta.75] - 2026-12-03

- **A move leaves the environment of apps that use a Coolify service exactly as it was.** An imported single-member service (Meilisearch, MinIO and the like) now also answers to Coolify's own container name for it (`<member>-<service uuid>`) on its private network. An app whose variable already names that container keeps the value unchanged; the move only joins the app to the service's network. A service imported before this release gets the same when its alias is added to its network, and a variable is still rewritten to the service's alias whenever the service does not answer to the name it holds.
- **A retried in-place run reads a database judged "another image" again.** A takeover whose database an older hub refused as a different image is put back and planned anew when the run is retried, instead of keeping that verdict.

## [0.1.0-beta.74] - 2026-12-03

- **A moved domain gets its certificate.** For a day after a project move completes, Tugra checks every 15 minutes which certificate each moved domain serves and asks the proxy again until a real one is served, so a first ACME attempt that failed during DNS propagation no longer leaves a domain on the default certificate.
- **A Coolify server can be taken over again after a give-back.** A database whose record an earlier takeover pinned to the exact image Coolify's container runs (Tugra's own local tag, kept after the give-back) was refused as "another image" on the next attempt, and the apps that use it were left out. That pin now counts as the same image; a local tag of any other image is still refused.

## [0.1.0-beta.73] - 2026-12-03

- **Retire a server from Coolify.** On the cleanup card of a server Tugra took over, once its checklist is complete. Coolify's database, its SSH keys and its `.env` are backed up next to Coolify and to an encrypted S3 destination, and each file is read back and compared by sha256 before anything changes. Then the server is archived in Coolify the way Coolify marks a server moved away: transferred, disabled, sentinel and metrics off, its proxy stopped for good. Nothing in Coolify is deleted, and the archive can be undone.
- **Take Coolify's SSH key off a retired server.** Through Tugra's own agent: `authorized_keys` is backed up first, only Coolify's line goes, and the last key on the server is never taken out (add your own key in the same step). Password logins can be turned off in the same step, checked with `sshd -t` first. Coolify then tries its key once more and the server must refuse it.
- **Empty variables show up in the environment check.** A variable that holds an empty value is listed as "Empty value", even when Coolify's container holds it empty too.
- **Build-time variables stay build-time.** When an app marks which variables are build-time, "inject env as build args" passes only those and leaves the rest of the environment out of the image.
- **MCP results keep their timestamps.** Dates in tool results (deployments, servers, backups) came back as empty objects; they are ISO timestamps now, and byte counts are text.

## [0.1.0-beta.72] - 2026-12-03

- **"Inject env as build args" no longer breaks Node builds.** `NODE_ENV` from the app's runtime environment is never passed as a build argument any more. Before, `NODE_ENV=production` reached every stage of the Dockerfile, so the install step skipped devDependencies and a Next.js or Nuxt build failed on a missing bundler plugin. A `NODE_ENV` set as an explicit build argument, or a variable marked build-time, still reaches the build.
- **A force push deploys.** When a push rewrites history, or GitHub cuts its commit list at 20 commits, the listed files cannot show that a watched path is untouched, so the app now deploys instead of skipping the push. Every push that reaches an app and does not deploy it now shows in the app's activity with the reason (auto-deploy off, held by a migration, no branch in the push), and a GitHub push for a repository no app tracks is logged on the hub.
- **A takeover says why it could not read a database.** When the check before the switch could not read a database, the takeover now records why (the login was refused, the database did not answer, or its rows could not be read) and shows it on the database and in the migration step, instead of only "verification failed".

## [0.1.0-beta.71] - 2026-12-02

- **Moves through a hub behind Cloudflare carry large images and volumes again.** Every relayed part of an app move, a project move's volume carry and an image carried from a build server now stays under Cloudflare's 100 MB request limit (64 MiB by default, 90 MiB at most). Before, a part over 100 MB was refused with 413 before it reached the hub, so a move of an image or volume larger than that failed and rolled back.

## [0.1.0-beta.70] - 2026-12-02

- **Read-only file system, per app.** An Image or Git app can run with a read-only root file system: it writes only to a fresh `/tmp`, its volumes and the paths you list (each an empty in-memory folder on every start), with one-click suggestions for Next.js and nginx. Applies at the next deploy; compose apps keep `read_only` in their own file.
- **Project move panel:** the line that says which app's build failed, and why, now shows its values.
- **Stored logs, 7 days.** Every Tugra app's container logs are kept on its server for 7 days (up to 200 MB per app), across deploys, restarts and moves — the live view only ever had the current container. Search them from the app's Logs tab (a window and a text) or with the new `search_app_logs` MCP tool (84 tools now). Nothing leaves the server. Starts once a server's agent is updated; earlier lines are not kept.
- **A project move hands over the backups.** The database copy on the new server takes the source's backup schedule and restore-verify drill (destination, time, retention), and the set-aside source stops being scheduled (its existing backups stay). Before, the copy had no schedule and the stopped source failed every night.
- **Builds can no longer take a server down.** Every image build is now admitted, capped and measured:
  - *Admitted by free memory.* A build starts when its server is idle; a second one only when the server's free memory holds both, sized from each app's measured build peaks (a high default before the first measurement). Otherwise it waits in the queue, and the deploy says why: "Not enough free memory, waiting in the queue (needs ~3.0 GB, 2.4 GB free)". Waiting builds are re-checked every 30 seconds. A server can also get a fixed upper limit (Server → Maintenance → Builds); the default is automatic. Rollbacks and app moves never wait.
  - *Capped.* The build's steps run in their own cgroup with a memory ceiling set from what is free at that moment, no swap, and a low CPU and disk priority. A build that needs more fails in its own log; the running apps and the server stay up.
  - *Disk checked first.* Before building, Tugra checks there is room (twice the app's last image, at least 5 GB). If not, it removes unused build cache and untagged images — never volumes, containers or tagged rollback images — and stops with a clear message if there is still not enough.
  - *Measured.* The build's peak memory is shown on the deployment and sizes the app's next build.
- **Build server without a registry.** An app can build on another server of its team and Tugra carries the image to the app's server through the hub (identical image id checked). Keeps big builds off a small server; no registry needed.
- **Cancelling a zero-downtime deploy always leaves one container serving.** A cancel could land after the new copy had joined the proxy's rotation, leaving the old and the new build both routed (half the page's files 404). The cancel now settles it: the previous version keeps serving and the new copy is removed; if the switch was already under way, the new version is kept and the previous one parked. The deploy log says which.

## [0.1.0-beta.69] - 2026-12-02

- **A rolling deploy keeps the container's address.** An app that answers to network aliases now gets them on its primary network when the new copy starts, and only its extra networks are re-joined after the health gate. Re-joining the primary network gave the copy a new address; an app bound to the address its own hostname resolves to (Next.js standalone without `HOSTNAME=0.0.0.0`) then stopped answering after the swap.
- **Moves to a small server build on the old one.** When the target has less than 6 GB of memory and the source has more, an app move builds the image on the source and carries it to the target, then deploys it there. A server picked to run apps cheaply no longer has to compile them (a Nest or Next build can want 4 GB of heap).
- **A project move builds every app's image before anything stops.** Nothing is copied or stopped until each app's image exists on the target for the commit it runs. If a build fails, the move ends with every app still running on the old server.
- **A failed build says why.** The move record keeps the end of the build output and calls out an out-of-memory kill with the server's name and memory, for both app and project moves (shown in the project move panel).

## [0.1.0-beta.68] - 2026-12-02

- **Build-time variables reach Dockerfiles that never declared them.** A Dockerfile build with build-time variables now builds from a copy of the Dockerfile with `ARG <name>` after every `FROM`, as Coolify did. A project built on Coolify no longer loses its `NEXT_PUBLIC_` / `VITE_` values (an API address falling back to `localhost`) on its first Tugra build. The copy is written beside the clone, never into it; a symlinked Dockerfile is refused.

## [0.1.0-beta.67] - 2026-12-02

- **In-place takeover: an app that uses a database by name is put on the database network before the switch.** If the env remap did not link it (for example a run whose remap was applied by an older version), the takeover links it itself before the app's copy is made, and the give-back takes that back. If the app cannot join (a compose or swarm app, or one that sets its own `--network`), the switch is refused with the app named, before anything is stopped.
- **The watch after the switch also counts server errors.** While the observation window is open, a moved host whose proxy answers a quarter or more of at least 20 requests with a 5xx fails the window with the host named. A health page can still answer while every request that needs the database fails, and now that is caught too.
- **Zero-downtime deploys for apps that came from Coolify.** An app that answers to network aliases (every app taken over from Coolify does) used to be replaced in place: stop the old container, start the new one, a short outage on every deploy. Now the new copy starts without the aliases, passes the health gate, takes the aliases while the old copy still serves, and only then the old copy goes.
- **Project moves keep apps connected to their databases.** The copy of a database on the target server now keeps the source's login and answers to the source's names, and the app keeps the database network during the move. An app imported from Coolify (a plain DATABASE_URL, not a link) works on the target without a variable changing.
- **Rollback survives an outside cleanup.** When another tool's cleanup (Coolify's nightly docker cleanup on a server it still lists) took the name of the image the live container runs, a rollback or a re-run names it again from that container instead of failing.
- **Coolify cleanup checklist:** variables a compose file derives (`MINIO_ROOT_USER=$SERVICE_USER_MINIO`) count as present.
- **Access hardening:**
  - Sending a test message on a notification channel and reading its delivery history need the channel permission.
  - Copying a DNS credential onto a server needs the integrations permission.
  - The team audit view shows other members' actions on this team only.
  - Traffic analytics show a project-restricted member only the apps they may open.
  - Agent terminal and log streams answer only from the server they were opened on.
- **API token tiers:**
  - The host root shell (bulk) needs admin, and its output needs read:secrets.
  - Moves, server provisioning, and the settings that run code at the next deploy (docker options, deploy hooks, container command, compose file, source, host mounts) need deploy.
  - Deleting a move's archived data needs admin.
  - Adding servers needs read:secrets, since the answer carries the enroll token.
- **Project move pre-check reads the apps' variables.** A database that an app outside the move reaches by name or address blocks the move with that app named. A database an app inside the move reaches by a plain address, and variables that cannot be read, are shown as warnings before anything starts.
- **Client portal members see only their own projects.** A member with a client (portal) role is always project-restricted. Turning someone into a client starts them with no projects or resources until access is granted. An accepted client invitation starts restricted, and the team page shows the access editor for client members. Changing an app's settings checks resource access as well.
- **Coolify inventory:** a notification channel counts as in use only when the channel itself is turned on, not just one of its event switches.
- **Safer file and download paths:**
  - A static site build removes any leftover generated Dockerfile and nginx config before writing new ones.
  - Backup and volume-backup restores from a URL accept only http(s), cap redirects, and refuse internal and private addresses.

## [0.1.0-beta.66] - 2026-12-02

- **A move never changes the code an app runs.** Moving an app (or a whole project) to another server now builds the exact commit the app runs today, not the newest commit on its branch. The build happens on the target before the old copy is stopped, so the downtime is only the data sync and the switch; if that build fails, the move stops before anything is touched.
- **Images that exist only on one server move with the app.** A database or app that runs an image kept only on its current server (for example after an in-place takeover from Coolify) now has that image copied to the new server and checked by its image id before it starts there. The move preview says so up front; an image that cannot be read blocks the move before anything is copied.
- **Project move: acknowledge warnings.** Warnings that need your OK (for example "your custom domain must point at the new server") are now checkboxes on the project move page instead of blocking the Start button.
- **Push deploys for a GitHub App added by hand: a guide instead of an error.** When the App's webhook or push event is not on, the Git Sources card shows the steps with links to the App's settings and the webhook address to copy, then checks again.
- **In-place takeover: apps keep reaching their databases.** When a database keeps the name Coolify gave it, the app's connection values stay as they are, but the app still has to join the database network to resolve that name. A takeover now links such an app to the database network even when there is nothing to rewrite. Before, the app could lose its database after the switch.
- **In-place takeover: an app that uses a database by name is put on the database network before the switch.** If the env remap did not link it (for example a run whose remap was applied by an older version), the takeover links it itself before the app's copy is made, and the give-back takes that back. If the app cannot join (a compose or swarm app, or one that sets its own `--network`), the switch is refused with the app named, before anything is stopped.
- **The watch after the switch also counts server errors.** While the observation window is open, a moved host whose proxy answers a quarter or more of at least 20 requests with a 5xx fails the window with the host named. A health page can still answer while every request that needs the database fails, and now that is caught too.

## [0.1.0-beta.65] - 2026-12-02

- **In-place takeover: new certificates are recognised.** The check that confirms a moved domain got its new Let's Encrypt certificate now reads the issuer the way openssl prints it (spaces around "=", and Let's Encrypt's newer intermediates such as YR1/YR2). Before, a real new certificate could go unrecognised and the cutover would wait for it until it gave up.
- **The proxy asks again for a certificate.** When a domain had no certificate to fall back on, a retried takeover now makes the proxy look at it again, so a certificate that failed earlier (for example while port 80 was closed) is ordered without restarting the proxy.

## [0.1.0-beta.64] - 2026-12-02

- **Object storage backups.** A new nightly job copies the buckets of a MinIO app into a separate bucket on an S3 backup destination: incremental (only new and changed objects), encrypted client-side with the destination's key, rate-limited (default 20 MiB/s) so the source server keeps serving, with versioning and lifecycle rules on the target (old versions kept 30 days, unfinished multipart uploads cleaned after 7). Each run checks object counts and sizes per bucket and decrypts a sample; a mismatch or failure raises the backup alert. Restore puts a bucket back from the backup. Find it under Backup Storage → Object storage backups.
- **Steadier agent connections.** The hub now closes an agent's connection only after two missed keepalive answers in a row (a dead link is still found within 60-90 s), so a short network blip between continents no longer drops running commands and terminals. Both sides log why a session ended.
- **In-place takeover of large databases.** The row-count check before a takeover now has time to count a table of tens of millions of rows instead of giving up after a minute.
- **Moved apps keep Coolify's deploy timeout.** An app moved from Coolify gets the same build and deploy window it had there (up to an hour) instead of Tugra's 5-minute default.
- **Cleaner projects after a move.** When a guided migration finishes, the automatic "imported" / "coolify" source tags come off the moved apps; apps of migrations that already finished are cleaned once.
- **Scheduler.** A hub shutting down no longer waits up to two minutes for a job nobody handles.

## [0.1.0-beta.63] - 2026-12-02

- **Backups can use a destination of another team you manage.** A database or volume backup may now store in a destination owned by another team when you hold that team's integrations permission; the destination pickers list exactly those. A destination id of a team you do not manage is refused (it was accepted before for database backups).
- **In-place takeover: a redirect to the same place counts as the same answer.** Coolify redirects www to the bare host with a 302, Tugra with a 301/308; the post-switch check now passes when both send visitors to the same address, instead of failing the cutover.
- **Server offline alert waits a minute.** A server whose agent reconnects within 60 seconds (an agent update, a network blip) no longer sends "offline" and "back online" pairs to every channel.

## [0.1.0-beta.62] - 2026-12-02

- **Push deploys for a GitHub App connected by hand.** A GitHub App added with its key only (no webhook) now has a "Turn on push deploys" button on Git Sources: the hub points the App's webhook at itself with a fresh secret through the GitHub API, so a push to a tracked branch deploys. An App that does not send push events is told how to tick it on GitHub.

## [0.1.0-beta.61] - 2026-12-02

- **A site that answers on both its bare and www name keeps doing so.** Coolify's "redirect: both" (serve example.com and www.example.com, no redirect) becomes Tugra's new "Serve both, no redirect" option; before, the www name was dropped and answered 503. The option is also in the app's domain settings.
- **A takeover leaves a database host as the app had it when that name still reaches the database.** In place, the database keeps the name Coolify gave it, so the app's variables are no longer rewritten to a `tugra_db_…` name, which a strict host check (AdonisJS, JDBC) refuses.
- **Coolify's Telegram and email channels come across with their real chat, topics and addresses.** Coolify 4.x stores the chat id, topic ids and the mail host, user, sender and recipients encrypted; they are now read like the tokens, through the sealed read (needs the agent on the Coolify server to be updated).
- **A server-sent event stream is never compressed by the proxy.** Live streams arrive as they are sent.

## [0.1.0-beta.60] - 2026-12-02

- **An app whose image already sets a variable is no longer held back from a takeover.** A value such as `HOST=0.0.0.0` or `PORT=3000` that the image Coolify built carries itself was taken for another app's leftover, because every app on the server holds it. The app's own image is now read too, and a variable it bakes with the same value counts as the app's own.

## [0.1.0-beta.59] - 2026-12-02

- **Coolify's notification events come across.** Coolify 4.x names each alert switch `<event>_<channel>_notifications`; the import now reads them, so a Telegram (or Discord, Slack, email, webhook, Pushover) channel arrives with the same events and topics instead of none.
- **A large Postgres database is counted during a takeover.** The row count before and after a takeover no longer stops at the database's own statement timeout.

## [0.1.0-beta.58] - 2026-12-02

- **A Coolify service is taken over with the domains its proxy serves.** A service such as MinIO keeps its domains in its containers' proxy labels while its own Coolify row is empty; the takeover now reads them (each host with its port) and gives Tugra's copy the same, or leaves the service out when a route cannot be served the same way. A give-back puts the copy's domains back.
- **The monitor Tugra makes for an app counts the app's own answer as up.** An API with no page at `/` (404) is no longer reported down; a 5xx, a timeout or the proxy's own no-route page still is.

## [0.1.0-beta.57] - 2026-12-01

- **An in-place takeover sets Coolify's own variables to the value Coolify ran with** when the imported record holds another one (an image app that Coolify ran with an empty `COOLIFY_BRANCH` and the import recorded as `main`). The app is no longer left out of the move for it.
- **Push-to-deploy is switched back on after a move whose import was reused more than once.** The apps an earlier run switched off are now found through every run in between, not only the one just before.

## [0.1.0-beta.56] - 2026-12-01

- **Containers with a host file or folder next to their volume are read in full.** Docker's template fails on a bind mount's missing name, so every mount of such a container read as empty: a database with a config file (a Redis with its own `redis.conf`) was left out as "data does not map", its run settings lost the file, and an app's host folder (uploads) was not seen. Every mount read now takes the optional fields by index, and a guard test keeps it that way.
- **A test planned by an earlier release is planned again** when it left an item out because the item could not be read or was not running then.
- **An image's run settings are read on newer docker** too (its config no longer has the field the read asked for).

## [0.1.0-beta.55] - 2026-12-01

- **A database whose image tag was pulled again is taken over.** When the same tag (`redis:7.2`) was pulled for another container after it was created, Docker lists the older container by its image id and the takeover read it as changed and left the database out, with every app that uses it. The container's own image is read now.
- **A leftover Coolify helper is not a deploy.** A Coolify helper container that has run for hours (left over from a deploy that never finished) no longer stops the test as "Coolify is deploying"; one started within the last hours still does.
- **Reconnect all reconnects every server of the campaign**, also when the Coolify host sits in another team.
- **Allow is one click:** a step that stopped only for the permission to read secret values is tried again as soon as it is given.
- cross-spawn pinned to 7.1.

## [0.1.0-beta.54] - 2026-12-01

- **Host folders move with the app.** In an in-place move, a folder of the server that Coolify's container mounts (uploads kept outside Docker, a config file) is mounted the same way by Tugra's container, writable exactly when Coolify's is, instead of leaving the app out. The docker socket and protected system paths are still never mounted.
- **A database backup the move holds until the switch counts as a backup**, so a database Coolify backs up no longer stops the test with "backup missing".
- **Coolify's catch-all with its custom error pages on** is recognised as Coolify's own and no longer stops the switch; the page says unknown hosts get Tugra's plain 503.
- **Time zone.** Every time in the panel is shown in the user's own time zone (Settings, Appearance), else the hub's (chosen in setup, detected from the browser, editable by the owner in Settings). No more raw timestamps in sentences; date pickers read and write in that zone.
- The watch after the switch counts down to the end of its window instead of to its next check.

## [0.1.0-beta.53] - 2026-12-01

- **The import binds to Coolify as it reads at that moment.** A guided run checked through a reconnected session, before secret values were allowed again, no longer fails the import with "apply mapping changed": just before applying, the import reads Coolify once more and goes on when this server's own apps are the same (a real change still stops it, with nothing created). A run that already failed this way can be tried again.
- **Approving shows at once that it was taken** and cannot be sent twice while the hub moves the step on.
- An in-place report says the data stayed on its own volumes instead of listing an uncompared dump; a finished run shows "Took", "Not estimated" and "Not measured"; one site reads as one site; the settings card says when the Coolify connection has ended instead of offering a Try again that cannot work.

## [0.1.0-beta.52] - 2026-11-30

- **Reconnect works across teams.** A campaign whose Coolify host sits in another team reconnects with that host's own team once the old session has ended, instead of failing with "server not found".
- **Every server given back can get a new run from the campaign page**, not only the one the campaign waits on.


## [0.1.0-beta.51] - 2026-11-30

- **Every imported variable is read from its own row.** Coolify copies variable rows with the same id when an app is cloned, so two apps could share one; the agent now answers a variable by its row and owner, and the hub never takes a value by the shared id. An agent too old for this stops the read by name instead of guessing.
- **An app never keeps another app's connection.** A value Tugra rewrote is kept only when it points at the app's own database or service; one that names another app's resource stops the test by name, and again before the switch.
- **Variable integrity check and repair.** The test compares every variable of every app with its own Coolify container (by fingerprint, values are never shown) and names the ones that differ; a repair writes the app's own values back. Also available as a read-only MCP tool.
- A server-level shared variable reference is shown as unresolved instead of being copied as text.


## [0.1.0-beta.50] - 2026-11-30

- **A database's health check is carried exactly as docker runs it.** A check written as several strings (`["CMD-SHELL","redis-cli","ping"]`, as Coolify writes Redis's) runs only its first string, the rest are shell parameters; Tugra's copy now runs that same call and compares it the same way, so the test finds such a difference instead of the switch.


## [0.1.0-beta.49] - 2026-11-30

- **An in-place takeover runs every app, database and service on the exact image Coolify's container runs.** When the tag on the server has moved to a newer image, or the image has no registry digest, Tugra keeps the container's own image under a local tag, so a search index or database is never opened by a newer version than the one that wrote it. The page names it, and the app, database and service compares check the image itself, not only its name.
- **Images a takeover runs on are kept on the server.** Like the volumes, they are pinned so no cleanup can delete them, and the pins go with the give-back.
- **A deploy uses the image already on the server when a registry no longer serves it** (MinIO's images, for example). A pulled image is still refreshed as before; an image that is neither downloadable nor on the server stops the deploy with a sentence that says so. Database and point-in-time restore images follow the same rule.
- Removing an app's images never forces the removal of an image another container or a pin still uses.
- The agent image takes its pinned MinIO client from this repository's byte-identical mirror when the upstream download fails.


## [0.1.0-beta.48] - 2026-11-30

- **Push-to-deploy comes back on after an in-place switch.** The push-to-deploy the import held (and the one an earlier run held for a reused import) is switched back on in Tugra once the takeover is verified, and off again if the server is given back, so a push deploys on exactly one side.
- **An app keeps reaching the services it uses.** An app whose variables name a Coolify one-click service (a search engine, a queue) joins that service's network in Tugra before the switch, and is put back on give-back. An app that cannot join is named and holds the switch. A service's keys are compared with Coolify's and carried before anything is stopped.
- **Giving a server back starts Coolify's databases and services before the apps that use them**, and Tugra's databases are stopped with the same grace period Coolify's get.
- **Reconnect works for runs past the first check.** A setting that can only be read with the consent (a service's compose file) no longer counts as a change of the plan, so the reconnect is not refused; the import step waits for a live session instead of failing, and skips the consent wait when it only takes over an earlier import.
- **Reconnect all puts a host's open runs on one session**, so one consent covers the whole campaign instead of each run ending the previous one's.
- The in-place run page shows the consent card for every step that waits for it.


## [0.1.0-beta.47] - 2026-11-30

- **The run page of an in-place move shows the fix where the failure is.** When its test needs Coolify read again and the run's session ended, the Reconnect button is on the card; when it needs the owner's consent for secret values, the consent card for the run's own session is right there.
- A failure listed on the campaign page without its detail is said without an empty placeholder.


## [0.1.0-beta.46] - 2026-11-29

- **Test again follows Coolify's latest deploy.** When Coolify redeployed an app since the takeover was planned (a push), the guided run gives the test back and plans again on the containers Coolify runs now, so the test and the switch always use the latest build. The takeover page names the redeploy and asks to plan again.
- **Push-to-deploy works after the switch for a reused import.** A run that reuses an earlier run's import inherits the push-to-deploy that run held, and the release after the switch turns it back on in Tugra, also for runs already past the import.
- **The agent removes its older images after a self-update.** Once the new agent runs healthy, older images of the agent that no container uses are removed; the new image and the previous one stay.


## [0.1.0-beta.45] - 2026-11-29

- **Test again tests the whole takeover again.** An app left out because its container differed from Coolify's is planned again from the start, so the variables Coolify's deploy put into its container are carried before it runs. An app that switches with its database is aligned at every test and checked once more before the switch; one that still differs refuses the switch before anything is stopped, by name. A retry of the run's test step always runs the test, and Coolify's proxy files are read again at every test.
- **Only the proxy files Traefik loads are judged.** Coolify's dynamic directory is read the way Traefik reads it: `.yml`, `.yaml` and `.toml` files, sub-directories included. A `Caddyfile` or any other file Traefik never loads no longer holds the switch; a `.toml` file is named on the page.
- **Routing matches Coolify's.** A www redirect is carried only when the app's Coolify domains include the www host, so a sub-domain is served (and its certificate ordered) for the hosts Coolify served. gzip, strip-prefix and the redirect are carried again onto apps imported by earlier releases at their next test.
- **Watch your sites checks the sites.** The watch step of an in-place run probes every domain of the takeover at its own path and fails on a host that stops answering.
- **A recreated Coolify proxy is taken over at the next test.** The switch refuses a proxy recreated since the test before anything is stopped, and the give-back finds Coolify's proxy by name when its container was recreated.
- The approval window counts from the first switch attempt for retries of that attempt; a later approval keeps its own window. Stopping Coolify's containers waits as long as their stop timeouts need.


## [0.1.0-beta.44] - 2026-11-29

- **The takeover's read of what runs on a server no longer fails on a network with no aliases, and says why when it does fail.** The census template used `join` on a network's alias list, which docker rejects when the list is null or untyped (a Coolify container on such a network made the whole read "unreadable"); it now ranges over the aliases. A bind mount has no `Name`, which failed the template the same way; optional mount and network fields are now read with `index`. A container or volume that vanishes between the list and the inspect (a `--rm` helper, a deploy) is skipped, one that exists and cannot be inspected is a failure, and the whole snapshot is tried up to three times. A failed read names the part (ps, inspect, volume-ls, volume-inspect, write, size, checksum, page) and the first line of docker's error (no secrets), and that is kept as the blocker's detail on the page, the run and the MCP status.
- **In place, an app runs with the variables Coolify's deploy put into its container.** `COOLIFY_FQDN`, `COOLIFY_URL`, `HOST`, `PORT` and the like are not in Coolify's API rows, so an app imported earlier lacked them and was left out as "would not run exactly like Coolify's container" with no names on the run page. At test time, before any swap, every variable of Coolify's container that the Tugra app lacks (or has with another value) is added to its encrypted environment with Coolify's exact value; a database host the env remap rewrote stays as Tugra has it. Only names are recorded (on the takeover and in one audit row), a second test changes nothing, and the run page now lists the names that differ.

## [0.1.0-beta.43] - 2026-11-29

- **A new campaign for a server you already gave back to Coolify now takes over the records the first import made.** The run no longer imports
  the same apps and databases again (every item used to be skipped, and the takeover stopped with "no app can be taken over"): it points at the
  earlier import, lifts the cancel the give-back left on it, imports only items that are new since then and moves them in, so REMAP_ENV, the
  login and settings alignment and the takeover plan work on the records that exist, and nothing is deleted or recreated. Records spread over
  two earlier imports, still held by a live run or made by another user are refused before anything changes, naming the server. A run that
  already failed with "takeover-no-apps" now has Try again: it runs IMPORT once more and goes on.

## [0.1.0-beta.42] - 2026-11-29

- **Coolify can no longer start a second copy of a moved app.** At an in-place switch Tugra switches off, through Coolify's API with the move's
  token, git-push auto-deploy of every moved app and the scheduled tasks and database backups of every moved resource (recorded first, turned
  on again on give-back), and puts a small guard on the server that stops any Coolify container of a moved resource the moment Coolify starts
  it (a push deploy, a Start or Redeploy) and raises a named alert. Without a token that may change settings the page says what stays on in
  Coolify; the guard still stands. A database Coolify backs up and Tugra does not blocks the switch until Tugra's backup is on.
- **Never two writers at the switch.** A recorded Coolify container that is gone or was replaced is never taken as stopped (the test is put
  back and done again); right before Tugra's copy starts on the data, and right after, no other container may write to it, by name. Every
  app tested next to Coolify's copy has Coolify's copy stopped once Tugra serves it, and an app whose variables say it sends mail or runs jobs,
  or that is a live client of a switched database (by address, public port or alias), is switched instead of run alongside. A give-back proves
  Tugra's copy stopped before Coolify's starts, and names what still runs when it did not.
- **The switch checks the whole server first.** A Coolify app outside the move that serves a domain, a preview, a deploy in progress, a
  container connected to a switched database, a switched app using a left-out database and a host port held by another container each block
  the switch by name before anything stops. A public database's `<uuid>-proxy` is stopped with the apps and started again on give-back.
- **Coolify's cleanup can never delete the data Tugra runs on.** Every Coolify volume an in-place takeover aliases is kept in use by a pin
  (checked at the switch, removed on give-back), and the cleanup pins any such volume before it removes Coolify's containers, or removes
  nothing. A digest-pinned database image already on the server is no longer pulled at start, an app started at the switch is waited for
  before its domains are judged, and Try again after a database login failure reads the login again.
- **A public database's proxy is found as Coolify really runs it.** Coolify starts `<uuid>-proxy` from a compose file with no labels, so it
  was never matched: the proxy kept its port and Tugra's database could not start on it. It is now matched by its exact name, stopped with
  the apps, kept stopped by the guard (which no longer looks only at labelled containers) and started again on give-back.
- **Big servers are read in full.** The list of every container and volume on the server is taken once and read in pages checked against
  its size and checksum, so a server with many containers is no longer refused as unreadable, at the switch or by the Coolify cleanup. When
  it really cannot be read, the cleanup says so instead of asking for an agent update.
- **The review says what Tugra could not see.** A database whose connected clients could not be read is named (an app that reaches it by
  the server's address would not be found), and every app tested next to Coolify's copy is named: a scheduler or queue inside the app that
  no variable name gives away runs twice until the switch.
- **A container Coolify replaces in the middle of the switch no longer keeps the others stopped.** The put-back starts every Coolify
  container that is still there and names the one that is gone; the give-back finishes once Coolify runs it again. After Tugra took the
  ports, nothing is touched and the page names it.
- **Not yet covered** (named here so nothing is silent): a project- or campaign-scoped COPY run still does not check live database sessions
  before its final dump, and does not refuse a scope that splits an app from its database; Coolify's ServerCheckJob may restart Coolify's
  proxy after a switch, which only the existing port watch notices; a left-out app that serves a domain is a review line the
  owner accepts, and previews or other routed apps outside the move block the switch by name rather than offering a one-click choice; a
  database image pinned only by tag is still pulled inside the switch window; without a Coolify API token a database Coolify backs up is
  only warned about, not blocked; the guard and its state volume stay on the server after a finished move, on purpose, for as long as
  Coolify may still deploy to it.
- **An app taken over in place runs exactly like Coolify's container, and this is proven on the running copy.** Before Tugra's copy is
  created, how Coolify's container runs is read on the server: its settings beyond the image (ulimits, tmpfs, capabilities, sysctls, DNS and
  extra hosts, init, the CPU and memory settings Coolify gives every container, the log driver), read-only mounts the app does not declare,
  and the variables Coolify's runtime adds itself (its container name, the commit, read from the image Coolify built when the plan has none,
  `COOLIFY_URL`, `COOLIFY_FQDN`, `COOLIFY_BRANCH` and `COOLIFY_RESOURCE_UUID`, empty where Coolify left them empty), each confirmed on the
  server by salted hash. What the app's record cannot say is recorded on it and added to every `docker run` (the app's own settings always
  win; capabilities, security options, devices and privileged mode only where the app allows privileged host options, which the page says
  when it names one of them).
  Once the copy runs it is read back next to Coolify's container and compared field by field: command, user, every variable (compared on the
  server by salted hash, no value ever leaves it), mounts, settings and network names. A copy tested beside Coolify's that differs is stopped
  and left out with the names of what differs; an app switched at the swap that differs puts everything back, named on the takeover and run
  pages. A container docker cannot reproduce here (a fixed IP, GPUs) is left out before anything starts. An app Tugra rebuilds itself runs a
  new image: it is created with Coolify's settings but not compared, and the run review says so.
- **A compose service's containers are read back next to Coolify's.** Tugra runs a service from its compose file and does not carry what
  Coolify gave its containers beyond the file (capabilities, limits, extra hosts, its own variables such as `SERVICE_URL_` values). Once
  Tugra's containers run, each one is now compared with Coolify's like an app, and what differs is named per container on the takeover and
  run pages as a warning (it does not put the switch back); before that, the page says what is not carried.
- **Coolify's own proxy files are read before the switch.** The in-place plan reads the files in Coolify's proxy dynamic directory on the
  server (only names, rules, paths and URLs leave the box: no key, no basic-auth hash, no password in a URL) and the options its proxy was
  started with. A file that routes hosts Tugra does not serve, or holds an uploaded or wildcard certificate, keeps the switch from
  starting and is named with its hosts on the takeover and run pages, as is a directory that could not be read; Coolify's unknown-host
  answer (its 503 catch-all or redirect) is carried to Tugra's proxy at the switch and removed again at a give-back, and options the owner
  added to Coolify's proxy (trusted proxy addresses, for example) are named as a warning. Custom routes, middlewares and certificates in
  those files are not carried yet; the page also warns never to delete `coolify.yaml`, the route of Coolify's own panel.
- **The switch keeps Coolify's valid certificate.** At the port swap Tugra's proxy used to drop Coolify's certificate for every domain and
  wait up to a minute per try for a new one, so HTTPS clients saw the proxy's default certificate meanwhile. Coolify's certificate is now
  kept as the one served while it is valid for more than 30 days (its end date is read on the server), and "Try again" and the timer never
  re-order such a domain. Once it enters its last 30 days (or its end date could not be read) it is renewed as before: the proxy serves its
  default certificate while it asks Let's Encrypt, up to a minute per try, and Coolify's goes back when none comes. Getting the new
  certificate before the old one is removed is not done yet; the takeover page says so. Orders are counted per registered domain across
  every takeover (at most 40 a week, under Let's Encrypt's 50), and a domain with none left keeps its valid certificate until the next pass.
- **"Runs exactly like Coolify's" is now proven on the running container.** The in-place database read now covers how Coolify's
  container runs beyond its command: ulimits (ClickHouse `nofile`), capabilities, security options, sysctls, devices, shm size, init,
  privileged, read-only root, DNS and extra hosts, hostname, CPU pinning, CPU and memory limits, swappiness, pids limit, the log driver
  (Coolify's fluentd log drain) and tmpfs mounts, and Tugra's container is created with every one of them. Coolify's health check is the
  check (Tugra's own no longer replaces it), and the live env wins over the env the import wrote. Once Tugra's container runs it is read
  back and compared field by field with Coolify's; anything that differs is named (never a value) and the whole switch is put back (the
  line before the switch now says the container is set up that way and compared once it starts, not that it already runs the same). A
  setting a container here cannot be given (a fixed IP, GPUs, a namespace shared with the host) keeps that database out by name.
- **Database TLS keeps Coolify's certificates in place.** Coolify's TLS certificate and key are writable file binds; a database with TLS
  on was held back as "volume unmapped". The in-place move now mounts the exact files (and Coolify's CA) with the TLS flags of the live
  command, so `verify-full` and `rediss://` clients keep working. A copy says per database that it cannot carry Coolify's TLS (the
  engine and what its clients see), and a Postgres copy that its certificate is a new one.
- **Coolify's runtime variables come along.** Coolify adds `PORT` (the first exposed port), `HOST=0.0.0.0`, `COOLIFY_URL`, `COOLIFY_FQDN`,
  `COOLIFY_BRANCH` and `COOLIFY_RESOURCE_UUID` to every non-compose app's container unless the app defines them. An imported app now gets
  the same ones (each only where the app has no variable of that name, values derived from its own settings), so an app that listens on
  `process.env.PORT` or binds to `HOST` keeps answering behind the proxy.
- **Path domains, force-https and gzip keep Coolify's routing.** A domain routed at a path (`example.com/api`) keeps Coolify's default of
  stripping the prefix before the app sees the request (off only where Coolify had it off, never for a Ghost image), Coolify's gzip
  compression is carried as the app's compress option, and an app whose Force HTTPS was off is named in the plan (Tugra redirects http to
  https). The in-place test probes such a domain at its own path instead of the host root.
- **A move keeps the jobs Coolify ran next to the apps.** A guided move (and every run of a campaign) now carries the source's scheduled
  tasks, database backup schedules and tags on its own once the import settled. Tasks and backups are created switched off and switched on
  when Tugra takes over (once an in-place move's swap passed its domain, certificate and database checks, after the point of no return or
  at the end of a copy), so a job never runs on both sides; giving the machine back, by the owner or by itself, switches them off again. A
  task or backup carried after that moment runs at once instead of waiting for a switch that already happened. A task keeps its server's time zone and the compose service it runs in. An
  in-place move does not reach the switch while the tasks or backups could not be read or created; the run says per section what was carried.
  The rest of the settings (notification channels, S3 storages, shared variables, server cleanup, members) can be carried from the run page,
  and the run names each of them with its count. Backups that Coolify ran on another time zone, or also pruned by age, say so.
- **Database backups and their S3 storages are carried.** The settings import has a "Database backups" section: each database's schedule and
  retention, uploading to the S3 storage it used. The storage's access key and secret are read from Coolify with the owner's consent, so
  nothing has to be typed; a backup whose storage is not carried yet keeps its copies on the server and says so.
- **An app Coolify deploys to more than one server is held back** with a plain reason (a move takes one copy, Coolify would keep deploying
  the others). Open pull-request previews (with their pull-request numbers) and preview settings are named as not moved.
- **Coolify's deployment history is kept, with its build logs.** Each moved app shows its past Coolify deployments (status, commit,
  trigger, time) under "Before the move" on its Deployments tab, and the build logs of the newest 100 open from there (the lines Coolify
  showed, every value the app runs with masked, read only when reading secret values is allowed for the import). A log that was not kept
  says why on the import. A Coolify with more than 20,000 deployments says that only the newest were read.
- **Push-to-deploy keeps working after a move without redoing each repository.** The secret a repository's webhook signs with is kept, so
  the webhook only needs Tugra's URL. With the new opt-in "Deploy keys" consent, an SSH repository keeps cloning with the deploy key Coolify
  used (already on the repository) instead of a new one to add. After an in-place swap the run names each git app whose pushes still reach
  Coolify's webhook, with the Tugra webhook to point it at.
- **An in-place move does not take a database away from something it does not move.** PREFLIGHT names every running container on the
  server that is not part of the move and reaches a moved database by its Coolify name (an app of another team, a stack left out), so it
  is moved too or pointed at the new address first; the owner can accept one that no longer needs it.
- **A private registry image is checked before a copy starts.** PREFLIGHT asks the target whether each image pulls without a login; one that
  needs a login the team does not have stops a copy until the registry is added (an in-place move warns), and the import gives the team's
  registry login to those apps. An image the target could not classify (no answer, a timeout) is named too.
- **Visitors with a stale DNS answer reach the moved app.** After a copy flips DNS, a resolver that ignores the lowered TTL, a zone whose
  TTL was never lowered or a client with a pinned address kept reaching the old server, where the apps are stopped. While the move is
  watched, the old server's Coolify proxy now forwards every moved host to the new server (HTTPS checked under the host's own name); the
  forward is removed when the move is finalized or the window is reversed. Where Tugra cannot reach the old server or its proxy is not
  Coolify's Traefik, the page names the hosts that stay unserved until the old answers expire.
- **An aborted move puts Coolify apps back at the code they ran.** With the API controller an abort used to start each stopped app with a
  Coolify deploy of its branch as it is then, which could be newer code. The freeze now records the commit each app runs and an abort starts
  it at that commit from the image Coolify keeps; a Coolify that cannot do that still redeploys, and the page names those apps. The run
  setup says this before the owner picks the controller.
- **A foreign database dump is inspected before it is restored as the superuser.** A PostgreSQL dump from a move or a URL import is now
  read as SQL and passed through a check before psql runs it: a `COPY ... PROGRAM` statement (also inside a function body), a psql
  client command or quoting psql would read differently stops the restore, and nothing of it is kept. pg_dump's restrict line carries a key
  drawn on the target, so psql itself refuses client commands. MySQL and MariaDB dumps load with `--binary-mode`, which turns off the
  client's shell commands. An ordinary dump restores exactly as before.
- **A git push no longer restarts a frozen Coolify app.** With the API controller the freeze now switches Coolify's auto-deploy off for
  every app it stops (only where it was on) and an abort switches it back on; when the token cannot do that, the page names the apps to
  switch off by hand.
- **The freeze holds for the whole downtime window.** Coolify keeps managing the frozen apps: a git push with auto-deploy on, or a Deploy
  or Restart click, starts a new container that writes into the source after the final copy. The final copy now reads the frozen writers
  again (through the Coolify API, or by container name on the host, so a redeploy's new container is found too) before it starts and
  before it passes, and so does the review before the point of no return and the cutover right before it commits; one that runs again
  stops the move with its name and the steps to put it right. Stopping it again no longer lets a stale copy through: a writer seen after
  the final copy started makes every database dump be taken again, a file copy it may have written to blocks the move for good (abort
  and start again), and one seen after the copy was done keeps the point of no return closed.
- **A PostgreSQL copy says when roles or settings would stay behind.** The dump of one database carries no other login role, no grant
  and no `ALTER DATABASE / ROLE ... SET`. The migrator now counts them on the source; when there are any, the rehearsal stops and asks the
  owner to recreate them on the Tugra database or confirm they are not needed, instead of a worker failing later with "role does not exist".
- **A copied git app is first built from the commit Coolify runs.** The import reads the commit of the app's last finished Coolify
  deployment and builds that, not whatever the branch holds on move day; once the move is past the point of no return the pin is released
  so the next push deploys the branch as before (a commit pinned in Coolify itself stays pinned). The import result names the commit.
- **An app's Coolify file mounts are no longer dropped without a word.** A directory mount is now carried like the bind it is, so its
  files are copied with the data. A single-file mount (a config file, a credentials file) is kept by Coolify as text and is not carried
  yet: the plan names each one so the owner adds it to the Tugra app before it goes live, and a migration run holds at its preflight,
  naming the apps, until the owner accepts that.
- **A MongoDB copy keeps every user and role.** MongoDB keeps all users in `admin`, so the copy used to drop them all, including the
  `readWrite` user Coolify creates on the default database: apps that sign in against that database got "Authentication failed". The
  users and roles are now restored under a staging database and merged, each with its own password, while the target's own login is kept.
- **A copy never leaves a second database behind in silence.** A dump carries exactly the one database it connects to. The migrator now
  counts the other databases of every PostgreSQL, MySQL and MariaDB server it measures (and tables kept in `postgres`); when there are
  more, or the list cannot be read, the rehearsal stops before anything moves and says so in plain words. The owner moves them first (a
  PostgreSQL data directory copy carries every database) or confirms, for that database, that they stay behind.
- **A copied Redis keeps its append-only file and its data.** A Coolify Redis or KeyDB without a config file runs with `--appendonly yes`;
  the copy now runs with it too instead of falling back to hourly snapshots. A restore into a server with the append-only file on (that flag,
  or a carried config file saying `appendonly yes`) no longer comes up empty or with the rehearsal's data: the old append-only files are
  cleared, the dump is loaded with the file off in a throwaway server of the same image, the file is turned on and rewritten there, and
  the real server then starts from it and must hold the same keys as the dump. Settings that cannot be read stop the restore.
- **MySQL and MariaDB dumps keep stored procedures, functions and events.** Moves and Tugra's own backups dump with `--routines --events
  --triggers`; before, procedures and scheduled events were left out while the row counts still matched.
- **A change elsewhere in the fleet no longer stops every queued server of a campaign.** Each campaign run is now bound to its own apps, not to the whole Coolify. A deploy, a new app or a deleted one on another server re-binds the run to the new plan by itself; a change of the server's own apps is named (changed, new, gone) and accepted for that server alone by typing its name.
- **Reconnecting after Tugra's read access ran out works.** A renewed session that has no consent for secret values yet is no longer read as "the plan changed", and a server whose own apps changed while the access was out reconnects too: its first check names the change and takes the owner's acceptance. Past that check a real change of the server is still refused. The campaign page says when the read access ends and offers one button to reconnect every server. The read access is not kept alive past its 12-hour end: the owner reconnects.
- **A server given back no longer stalls the campaign.** The campaign page names the server and offers "Make a new run for it" or "Leave it on Coolify and go on". A start the hub could not make is shown with its reason and the one thing to press, and the owner is told once.
- **The owner is told when the move needs him.** Waiting for an approval, a reconnect or an answer, a stopped run, a wait that lasts and a stopped campaign go to the team's notification channels, once per wait.
- **The dark tests run at most one server ahead of the switch.** A switch is refused (nothing touched) when Coolify redeployed an app after its test; the retry tests again. A test has no age limit of its own: a changed configuration is still caught by the takeover's plan check.
- **The hub update waits only while a server really switches or a run really works.** A campaign waiting for approvals no longer holds it for days, a run that is aborting, rolling back or reversing always holds it, and a forced update still waits for a switch or a freeze in progress.
- **Only the switch waits for its turn.** Every other approval of a campaign is given at once; while another server switches, or stopped half way, the run page and the campaign page name that server and link to its run before anything is typed.
- **The source servers of a copy run are locked** against an in-place takeover while the run is open, also when the copy run is a promoted dry run or a campaign's new run for a server.
- **Apps that use a database on another server of the move are named at planning**, with what to check after that server switches, when the plan records the link (the database's Coolify id in a variable, or the same environment). An app that reaches a database through a server's address and public port is not recorded: the placement page says so whenever databases and other servers' apps switch in different runs.
- **The campaign and run pages say the truth:** a campaign that began with a dry run reads done, the import counts this server's apps only, apps tested after the switch no longer read "Checking...", databases are not "taken over" before the switch, every refusal and risk is a sentence, a retried step counts from the retry, a live line names the sub-step, and the agents line of Move off Coolify counts the servers as they are.
- **Making a campaign reads the fleet once**, and a create that timed out sends the owner to the campaign instead of making a second one; a create whose runs all undid themselves can be sent again. The create is still one request: a very large fleet can still time out, and the page then counts the runs that were made.
- **A start refusal on the campaign page goes away once its run no longer waits** (started or aborted by hand, or its server left on Coolify), and "another run holds this server" reads as a sentence that says to open that run.
- **The takeover panel words every refusal**, including a switch refused because Coolify redeployed an app after the test, a database that would not run like Coolify's, and settings that could not be carried. A takeover recovered after a restart mid-switch no longer shows a live sub-step, and a run paused because its starter lost the rights it needs tells the team so instead of "waiting for you".
- **A campaign's later servers no longer get stuck on "the project already exists".** When one Coolify project spans several servers, the first run's import creates the Tugra project and the next run used to fail PREFLIGHT with a mapping conflict nobody could accept. A project that only earlier imports of the same source put resources in is now merged into without a question, and the run's events name the run that created it. Any mapping conflict that still needs a decision can be accepted on the run page (it is recorded into the run), and a run that is already stuck passes on "Check again".
- **A move takes over every app, including the ones with no domain.** In an in-place Coolify move an app with no domain (a queue worker, a
  cron runner, a bot) was left running under Coolify, where it lost its database the moment the databases switched, and a later cleanup
  would have removed it. It is now taken over like any other app: same image, data, variables and restart policy, never started beside
  Coolify's copy (it would work twice), stopped on Coolify's side and started under Tugra at the switch after the databases it uses, then
  checked by its container (running, healthy, steady on two polls). One that does not come up puts the whole switch back and is named. A
  compose service with no domain is switched the same way, a server with only such apps no longer fails at the switch, and a give-back
  stops Tugra's copy before Coolify's starts. A run that was planned before this and waits for approval is planned again at the cutover and
  told, by name, which app is now included before anything is switched.
- **A move changes nothing a database runs with.** An in-place takeover reads the command, entrypoint, every option (`--appendonly`, `--save`,
  `--maxmemory`, Postgres `-c` settings, MySQL arguments, config-file arguments), env, user, health check and read-only mounts of Coolify's
  database container on the server, keeps them encrypted on the Tugra database and creates Tugra's container from them whenever it is
  (re)created, so a restart or redeploy keeps them too. Only the name, labels and networks differ. Before this, Tugra started Redis without
  `--appendonly yes`: on Coolify's data it loaded only the older snapshot and then overwrote it.
- **Database checks prove the password Tugra knows and Redis persistence.** The check after the start logs in to Tugra's own container with the
  password of its record (never a variable the container may not have). For Redis, KeyDB and Dragonfly it reads `INFO persistence` and the key
  count: an append-only file that is off where Coolify's was on fails with `persistence_differs`, and keys that never expire missing after the
  start fail as rows differ, so a rollback to an older snapshot can never pass.
- **One more line per database before the handover.** DEPLOY_DARK and VERIFY say "runs exactly like Coolify's (command, settings, login)" or name
  what differs (option and variable names only, never a value); a command that cannot be read or carried keeps the database out by name and
  the swap does not start.
- **A copy says which Redis flag it does not carry.** Coolify starts Redis and KeyDB with `--appendonly yes`; a copy cannot keep it yet (a Redis
  with the append-only file on ignores the dump a restore copies in), so the plan names it as not carried instead of dropping it quietly.

## [0.1.0-beta.41] - 2026-11-28

- **A move never changes a database's login.** Every database imported from Coolify (copy or in place, every engine) is created with the
  user, password, root password and database name Coolify has: read from the REST API with `read:sensitive`, from the agent's sealed
  read (now asked for every database, a Redis password from the database's own variables), and in an in-place move from the Coolify
  container's own environment on the server. When it cannot be read the import stops with the database's name; a fresh login is never
  made for a Coolify database. The apps' variables are then rewritten for the new host only (user, password and database name stay
  as they are), also for split variables and a second role. MySQL / MariaDB keep their separate root password. Redis, KeyDB and
  Dragonfly (password only) no longer block the in-place run: the record keeps its own user and database names and only the password
  is aligned.
- **A copy tells you which apps sign in as a second database user.** A copy brings the data under the database's own login (owners
  and grants are not carried), so another user in an app's connection string does not exist on the new database. The env remap
  now lists such an app as `(db-role)` / `db-role-missing`, before the move, so the user can be created first. An in-place move keeps
  the data directory and all its users, and is not asked.
- **A run that already went past REMAP_ENV is repaired on "Try again".** Before anything of Coolify's is stopped, the takeover sets
  Tugra's record to the login the data has, takes the earlier env remap back and applies it again for the host only, and refuses the
  swap by database name when a record still differs. Same call twice changes nothing.
- **Database checks say what is wrong.** One line per database in DEPLOY_DARK / VERIFY: same login as Coolify, or the fields that differ
  (hashes only). After the start the check waits for the engine to open and tells a refused login, an engine that never opened and
  rows that differ apart, naming the database. The check proves the password (Postgres over the container's own address, Redis and
  Mongo with their password, NOAUTH no longer counts as alive). A Postgres or MySQL / MariaDB whose password is kept in a file
  (`POSTGRES_PASSWORD_FILE`, `MYSQL_ROOT_PASSWORD_FILE`) is proven with that file; a Mongo password with spaces reaches the client whole.
- **Databases of a service get the same check.** After the stack starts, a database-like member gets the same bounded time to open as
  a standalone one, and a refused login, an engine that never opened and rows that differ are told apart, by the member's name.
- **A failed import step names the items.** "N items failed to import" now lists them (a database whose login could not be read is
  named), still retryable.
- **A move keeps what Coolify runs.** An app gated by HTTP basic auth moves with its gate (same user, same password; the consent
  card now lists "Basic-auth passwords", on by default) and the plan holds a gated app back when the gate cannot be read instead
  of moving it public. Resource limits (memory, CPUs, swap, CPU weight, CPU pinning) of apps and databases, host-published ports,
  the health check Coolify ran, the Dockerfile build target, custom Docker run options and pre/post deployment commands are
  carried; what Tugra refuses is named in the import result, and what has no Tugra target (database run options, init scripts,
  a memory reservation) is listed in the plan as a warning.
- **The host names other apps use keep working.** A Coolify app and database also answer to the name Coolify gave them (the
  resource uuid) and to their custom network aliases, dotted ones such as `api.internal` included, as Docker network aliases.
  In place, the Tugra copy of an app starts with the restart policy Coolify's container had.
- **A move that was imported by an earlier release is brought up to date before anything is stopped.** Apps and databases created before
  this release have no basic-auth gate, limits, published ports, health check, run options, deploy hooks or host-name aliases.
  "Try again" (and the first test of a run) now reads Coolify again through the run's source session and sets exactly those on the
  existing records; push-to-deploy, builds and domains are not touched, and a second try changes nothing. An app whose gate cannot
  be read stops the run by name (moving it would open it to everyone), as does a source session that ended or an agent consent that
  no longer stands, each with its own message. A swap on apps tested before their settings were carried is refused: undo the move
  and start it again.
- **A gated app is held back on the API path too.** A Coolify token without `read:sensitive` cannot give Tugra the gate's password,
  so the plan now blocks the app instead of creating it open. The agent path's health check also carries the response text Coolify
  expects.
- **The migration lab runs a real-Coolify-shaped move.** Two new scenarios build a Coolify box the way a customer's looks (a
  `coolify-proxy` with an `acme.json`, uuid-named PostgreSQL and Redis with their own random users, databases and passwords, an app
  that logs in to them by the Coolify host name), install the Tugra agents with the real installer line, and drive the guided run through
  the REST API: L17 takes the box over in place (credentials, the app's login, data, certificates, ports, give back, and the same after an
  upgrade and a retry of CUTOVER), L18 copies it to a second box. A password is checked by logging in over TCP from a container, with a
  wrong-password control, not through the database's unix socket. They fail today on the credentials a move mints instead of carrying.
- **The Coolify-shaped lab judges what a move really keeps.** The container check no longer expects Coolify's proxy to be recreated, so it can
  pass once credentials are carried; a Redis is judged by the password it starts with, not by how its command line is spelled; MariaDB is
  recorded, logged in to, hashed and compared end to end (its separate root password is a printed finding); the copy scenario's physical leg
  really asks the plan for the volume copy and its logical leg records the roles, ownership and grants the dump lane drops. The Actions tab
  lists the new items and has a `strict` switch that fails every tracked difference.

## [0.1.0-beta.40] - 2026-11-28

- **In-place takeover test reaches the sites.** The check that compares each site through Coolify and through Tugra ran inside
  the agent's container and could reach neither proxy, so every site read "does not answer like Coolify". It now runs on the
  server's network, waits until each app is up, tries again for three minutes before it fails, and shows what each side
  answered (status, size, redirect) next to each other.
- **A move on the same server asks less.** PREFLIGHT says once that every app keeps the exact image Coolify runs, the checks
  cover only this run's servers and apps, and REMAP_ENV names the apps and keys it means and does not ask about references the
  takeover leaves as they were. Failed steps fill in the names in their sentence, and the attempt counter counts real retries.
- **Shorter run and campaign pages.** One card says what happens now and what to press; apps show their icons; the campaign has
  its own address, starts when created, counts "2 of 2 apps switched" for its own server, and hides cancelled runs behind a filter.

- **Checks and clean-ups that look at the server now look at the server.** The agent runs as a container, so a script that
  asked for `127.0.0.1`, the proxy's network or a host folder was answering about the container. The TLS dark check of a
  same-host takeover, the loopback check after a swap and the certificate checks now run on the server's own network. Coolify's
  certificates (the fallback while Let's Encrypt issues), service bind folders, the Coolify leftovers scan and removal, the
  move preflight's host folders and the port allocator's listening ports read the real host.
- **Fleet "Run command" runs on the server.** Uptime, disk, memory and the other diagnostics answer for the box, not the agent
  container; when the host cannot be entered the command fails with a reason instead of running in the container.
- **Network graph shows the server's traffic**, not the agent's own. The proxy access log (Traffic Analytics) is rotated by the
  agent at 50 MB, three compressed copies kept, instead of a host logrotate file that could never be installed. A disk path set
  with `TUGRA_DISK_PATH` survives agent updates.
- **Localhost is refused where it means the agent.** S3 backup destinations and log drains cannot point at `localhost`
  (use the server's own address), and an agent installed against a hub on the same machine uses the host network.
- A large Coolify clean-up no longer fails to start: the removal script is a few dozen bytes per leftover instead of about
  1.3 KB, and a script too big for one command is refused with a clear message instead of a silent `E2BIG`. The host-folder
  probes keep the capability to look inside another account's private home, so such a folder is no longer reported missing.
- Build tools (Nixpacks, Railpack, pack) are kept under `/etc/tugra/bin` so an agent update no longer downloads them again;
  the agent image ships `jq`.

## [0.1.0-beta.39] - 2026-11-28

- **Guided moves start from a page.** The launch is its own page instead of a dialog. For servers that stay on their own
  machine it shows only what applies: the servers, the optional rebuild per app, the certificate email and the observe
  window. Creating the runs shows progress per server, and one button starts the move.
- **Start all, with live steps.** A campaign starts with one action: the hub starts each wave when the earlier ones are
  safe, and swaps still happen one at a time behind their own approval. The campaign and run pages show a live step
  list like the updater's, say what needs you, and say that closing the page stops nothing.
- **Import sessions stay alive while you work.** Every action renews the session, open runs keep theirs alive, and a
  run whose Coolify session ended offers one Reconnect to Coolify button. A queued run no longer asks for an API token.
- **Faster service preview.** The service stacks preview reads names, images and volumes only; values are read at apply.

## [0.1.0-beta.38] - 2026-11-28

- **Moves keep the exact image.** Tugra reads the image each source container runs and pins the imported app,
  database and service to it (`repo:tag@sha256:…`). A service on `:latest` keeps running the version it ran on
  Coolify after the takeover, a move to another server and any redeploy. The preview shows each pin with its version,
  and you can untick it per item. Nothing is guessed when the source does not report a digest.
  On a move to another server, an image app waits until the image the source runs is known, and a database or
  service that would start without it is named in the run events, the report and the safety card.
- **In-place preview.** Service stacks that stay on their own machine say their data stays where it is, copy-path
  notes show only for what moves, the Git repositories card lists only the apps you move, and the notification
  channels of an agent import say how to allow their tokens. Reading the service stacks always ends in content or an
  error with a retry.
- A database pinned to the exact build of its standard image still counts as standard, so backup drills and point-in-time
  restores ask for the same permissions as before.
- **Faster releases.** Images build natively for amd64 and arm64 and are signed as one release.

## [0.1.0-beta.36] - 2026-11-28

- **Updates wait for running work.** The hub updates itself only when nothing is running: no migration, takeover,
  cutover, deployment, backup, restore, rollout, swarm change or patch. Agents wait per server. Settings shows what an
  update is waiting for, and an owner can still update anyway.
- **Coolify moves, checked end to end.** The whole path from reading Coolify to shutting it down was mapped and every
  scenario traced through the code. 49 issues were fixed, among them:
  - A read through the agent with secret values allowed no longer shows an API-token blocker on every app.
  - The secret-values consent lasts for every run of a campaign and ends with its import session.
  - A campaign moves only what you picked, with the data modes you chose.
  - Databases on pgvector or timescaledb keep their image and version.
  - Give back is refused on the hub once Coolify is cleaned up, and a takeover interrupted by a hub restart can be
    given back.
  - Certificates that could not be issued are tried again when you ask, and a short agent outage at cutover can be
    retried.
- **Clearer import wizard.** Nothing is pre-selected on the scope step, servers that stay on their own machine say
  their data stays where it is, notes follow your selection, you can go back to matching, and a changed Coolify is
  read again with your choices kept.
- **Every button shows progress.** Buttons and selects that call the hub now show that they are working and what
  happened.
- MCP and OAuth responses escape U+2028 and U+2029, which some clients treat as line breaks.

## [0.1.0-beta.35] - 2026-11-27

- **Coolify teams land in the right Tugra teams.** After the Coolify read, each Coolify team is matched to the Tugra
  team of the same name, or you pick one, or create it in place. Matching, scope and placement then stay inside the
  mapped team, and the team filter says what it shows ("Northwind team: 7 of 28").
- **Icons on every resource.** Apps, databases and services show a brand icon from their image, or the site's own
  favicon, fetched by the hub and cached. Pick a different icon from the set on the resource's settings page.
- **Move from CapRover.** CapRover joins Coolify and Dokploy as an import source: apps, images, env, volumes, ports,
  domains and databases are read with your dashboard password, which is never stored.
- **MCP clients sign in with OAuth.** MCP clients can connect with OAuth 2.1 (PKCE, short-lived tokens, rotating
  refresh tokens) next to personal access tokens. You pick the team and scopes on a consent screen, scopes never
  exceed your role, and Settings lists connected clients with revoke.
- **arm64 images.** Hub, web and updater images now ship for linux/arm64 next to amd64, so arm64 servers install from
  the published images.
- **366 one-click templates.** 82 new templates, among them Plausible, Prometheus, Loki, Ollama, LibreChat, Firefly
  III, Ghostfolio, Baserow, Planka and ONLYOFFICE.
- **Signed usage stats.** The anonymous usage stats go to api.tugra.io, signed with an ed25519 key your hub
  generates, and are tied to a hub ID made from that key. Settings lists every field sent. `--no-stats` and
  `TUGRA_STATS=0` turn them off; the older names still work.

## [0.1.0-beta.34] - 2026-11-27

- **Coolify opens on the agent.** The import starts on "Connect through the agent", the recommended way that needs no
  API token, and lists it first. The token form opens by itself only when you bring a Coolify address with you or
  used one last time, and the page no longer asks for a token while the agent is chosen.
- **Fewer surprises at the last step.** A takeover server that is busy with another run, or whose ports a proxy
  already holds, is refused on the start screen. Servers a live run places a part on show as busy in the launcher,
  and a run's summary lists every server it places something on. An app that shares its data with another one is
  marked as not rebuildable before the plan, not after.
- **Source agents are named before the switch.** A finished dry run lists the source servers that have no Tugra agent
  yet, and the promote step shows them again, so you can connect them before the live run starts.
- **Coolify checklist.** Matches made only by address are marked as such, "Read this Coolify first" links go straight
  to the Coolify host, and the checklist checks the probable machines for you.
- **Smaller fixes.** Screens say "usage stats" where they said "telemetry".

## [0.1.0-beta.33] - 2026-11-26

- **One move across many teams.** One Coolify often manages servers that sit in different Tugra teams. Taking them
  over together now makes one campaign per team in one step (the owner role is checked in every team before anything
  is written) instead of failing at the placement step. Move off Coolify finds the Coolify host in another team and
  shows each team's servers, and "Take over in place" works from any team.
- **Your answers carry forward.** A server you confirm as the same machine shows as confirmed on the next steps and
  is placed on itself, so the same question is never asked twice. "Confirm all suggested" answers the obvious matches
  at once, and the buttons respond immediately.
- **Machines are checked for you.** "Check these machines automatically" probes the Coolify servers through the
  Coolify host over its own SSH keys, read-only and without installing anything, and compares each sshd host key with
  the one the Tugra agent reports; matching machines turn from "probably the same" to "same machine".
- **Only the team you picked.** After you pick a Coolify team, matching, the scope and placement list that team's
  servers and projects, and "Everything" means everything of that team. "Show all teams" brings the rest back.
- **Choices that cannot work are not offered.** The launcher marks busy servers, an invalid same-server takeover, a
  copy onto the machine the source already runs on and a source that changed since you read it, at the step where
  you choose, with the way out, instead of refusing after the click. Only a server where the agent found Coolify can
  be read.
- **Smaller fixes.** Typed confirmations show the expected name as a placeholder with a copy button. The server page
  leads with "Read this Coolify" instead of asking for an API token, and the Coolify read page opens its rows through
  the agent. A cleanup that only needs a Coolify read says so instead of "Failed". The Servers total names the team
  it counts. The browser tab shows the Tugra icon. A refreshed import says it picked up where you left off.

## [0.1.0-beta.32] - 2026-11-26

- **Move off Coolify through its own server.** Connect the Tugra agent on the server Coolify runs on and Tugra reads
  Coolify's whole database in one consistent snapshot: the same plan the API-token import builds (checked by a parity
  test), plus notifications, shared variables, scheduled tasks, tags, members and service files. Secret values (env,
  compose, Dockerfiles, labels, database settings) are decrypted on that server inside a short-lived helper with no
  network and a read-only filesystem, sealed to a key that exists only for that read, and opened by the hub in memory
  before they are stored encrypted. Reading them needs the team owner's consent (type the server's name), is
  time-limited and audited. A value that cannot be opened holds back only its own item.
- **Agents on every Coolify server in one go.** From the Coolify host card, install the Tugra agent on Coolify's other
  servers over Coolify's own SSH keys (they never leave that server): at most four at a time, servers that already
  have an agent are skipped, the host key is pinned and checked again after enrolment, and every step can be undone.
  A real move does not start while a source server has no online agent.
- **Servers are matched on evidence.** A Coolify server is "the same machine" only on proof (sshd host key, or both
  machine id and Docker engine id); a public address alone is probable, a private address or a name is weak, and the
  owner can confirm or reject a match (refused when the identity facts differ). No target is ever picked silently.
- **Take a server over in place.** Apps, databases and compose services keep running on the same machine: Tugra starts
  the images Coolify already built (no rebuild, or rebuild and verify per app if you choose), reuses their volumes
  without copying, tests every domain behind its own proxy before taking the ports, issues new Let's Encrypt
  certificates right after the swap (Coolify's certificate only covers the few minutes until each new one is
  verified), checks databases against a before/after fingerprint and reverses itself on any failure. "Give back to
  Coolify" restores the old containers and proxy in one click. Several servers, or a mix of in-place and moved
  servers, run as a campaign of runs.
- **Clean up and consolidate.** A completeness checklist compares every Coolify item with its Tugra counterpart
  (apps, databases, services, domains and traffic, env keys, volumes, scheduled tasks, backups, notifications); only
  when it is complete can the owner remove Coolify's leftovers on a server (containers, networks, images, its own
  folders; never data volumes) after reviewing the exact list. Move a whole project, with its apps, databases,
  services, volumes and domains, to another server with a verification report, a temporary address, the DNS step, a
  7-day safety copy and an owner rollback.
- **"Move off Coolify" page.** One page walks the owner through take over, clean up, consolidate and shut down, with
  per-server progress; it is in the sidebar and ⌘K, and each server has a direct "Take over in place" button.
  Read-only MCP tools and `tugra coolify` show the same status.
- **Import picks nothing for you.** Source servers are matched to Tugra servers by address and host name; every row
  says "Same machine (in place)" or "Another server", a server without a target blocks Continue with the reason,
  offline or agentless targets cannot be chosen (the hub refuses them too), the team follows the matched servers,
  choices survive a refresh, and every Move and Adopt button says what it needs first.

## [0.1.0-beta.31] - 2026-11-25

- **In-app updates work again.** beta.30 sized Postgres and Redis through a `command:` on those services; the in-app
  updater never recreates the database or Redis, so it refused the update ("changes services the in-app updater does not
  recreate", nothing changed). The postgres and redis services are back to their beta.29 shape, and the hub now applies the
  RAM profile's sizing itself when it starts: Postgres through `ALTER SYSTEM` + reload (`shared_buffers` and
  `max_connections` at the next Postgres restart), Redis through `CONFIG SET maxmemory` with `noeviction`. An install
  without a profile is left exactly as it is. Update from beta.29 directly to beta.31.

## [0.1.0-beta.30] - 2026-11-25

- **A light hub: about a sixth of the disk, flat memory as the fleet grows.** Metric rollups run inside Postgres in
  15-minute slices (the hub holds no sample rows), history keeps 1-minute buckets for 48 hours and 5-minute buckets for
  28 days, raw container samples are kept 6 hours and host samples 26 hours, and old rows are pruned in small batches.
  On a seeded 27-server fleet the metrics tables shrink from 9.1 GiB to 1.5 GiB (50 servers: 19.3 → 3.2 GiB). Agent
  telemetry is written in 5-second batches, "last seen" is kept in memory and flushed every 30–60 s, unchanged container
  states are not rewritten, and the periodic jobs share one scheduler queue and one Redis connection. Panel reads that
  many tabs poll are answered once per 1.5 s per permitted set, with ETags, and pages poll 4x slower after a minute
  without input (anything watching a running operation stays fast). With 24 browsers, hub memory peaks at 262 MB for
  50 servers and 326 MB for 200 servers (beta.29: 345 / 636 MB).
- **The hub sizes itself to the host.** The installer picks a RAM profile (tiny under 1.5 GiB, small under 3 GiB, standard
  above; `--profile=<name>` overrides, `--doctor` shows which fits) and sets the hub and web heap caps, Postgres, Redis (with
  `noeviction`, as the queues require), the hub's database pool and, on small hosts, memory ceilings for hub, web and Redis. A
  1 vCPU / 1 GB host runs the stack with 50 servers and 1000 containers at about 0.4 GB idle. Installs that never ran a profile
  keep working on today's behaviour or better.
- **Hub health.** Settings shows the hub's own memory, heap limit, event-loop delay, restarts, database connections and
  largest tables, Redis memory and queue depths; Needs attention warns before the heap limit is reached.
- **The host shell opens on the host.** "Open host shell" used to land in the agent container (no PM2, no /home); it now
  enters the host from a short-lived helper made from the agent's own image and gives a root login shell with the host's
  own profile. Container terminals are unchanged.
- **Scans stay current.** Select servers and scan them together from the Servers list; a scan taken with an older agent
  or older than a day refreshes itself when the server page opens; the fleet-wide "listening on all interfaces" count
  works (it was always empty), and the wording now says what is measured.
- **Dependencies.** zod 4 (fixes a high-severity memory-exhaustion advisory) with the API's error wording kept, NestJS 11
  on Express 5 (fixes a moderate advisory), pnpm 10 with an explicit build-script allow-list, Alpine 3.24 for the GeoIP
  build stage. `pnpm audit`: no known vulnerabilities.
- **Smaller fixes.** The Tugra mark is no longer cropped in the scan; software logos show for scans stored before they
  were added; the in-app guide links (first setup, add a server, connect GitHub, move from Coolify, domains, imports)
  open on tugra.io instead of a 404.

## [0.1.0-beta.29] - 2026-11-25

- **The hub stays small with a real fleet.** Fleet, dashboard and server pages asked for "each server's latest sample"
  by loading every raw metric row of the last 48 hours into memory; with 27 servers one dashboard tab could push the
  hub past 8 GB and a 4 GB host OOM-killed it. Latest, hottest and history reads now run in SQL (one row per server,
  ranked and limited in the database, history thinned before it leaves Postgres), the server list no longer carries
  scan and GPU reports, a live log stream whose reader stalls is closed instead of buffering, and metric rollups read
  15-minute slices so a long catch-up after downtime can't exhaust memory. Measured on a seeded 27-server fleet: one
  dashboard 8.3 GB → 207 MB, "Scan again" 7.0 GB → 189 MB, fleet latest 17.5 s → 22 ms.
- **Safety nets for small hosts.** The installer adds a 2 GiB swapfile on hosts with 4 GiB RAM or less and no swap
  (`--no-swap` to opt out, shown in `--doctor`), and the hub's V8 heap is capped (`HUB_MAX_HEAP_MB`, default 768).
- **Move PM2 apps to Tugra in place.** From the server scan, each PM2 process can run as a Tugra-managed container in
  the same folder, on the same port, with the same environment and user, so CloudPanel vhosts and DNS stay untouched.
  A plan preview comes first; if the container does not come up, the PM2 process is restored exactly as before.
  Owner-only and audited. PHP sites stay on CloudPanel for now.
- **Exposed services warning.** The scan flags databases, caches, queues and admin UIs that listen on the public
  network (MySQL, PostgreSQL, Redis, MongoDB, Memcached, Docker API and others) with a plain fix hint.
- **Adopt a docker compose stack in place.** A whole compose project can be adopted without recreating its
  containers; Coolify and Dokploy containers point to their import instead of Adopt.
- **Update without restarting apps.** OS updates default to "keep apps running" (the container engine is held for
  the run, needrestart cannot restart Docker); packages are grouped into container engine, kernel (needs reboot) and
  other; the same option is in bulk updates.
- **Fair prices for every provider.** Dated public price lists for Contabo, OVHcloud, Netcup, Akamai/Linode, Scaleway
  and IONOS; Contabo is recognised from its hostnames; an unknown provider asks for your price instead of showing
  another provider's plan; DigitalOcean and Vultr prices sync when their API is linked.
- **Smaller fixes.** Instant tooltips on server badges and actions; automatic updates are on for new installs and a
  "Turn on automatic updates" link shows while they are off; brand logos for scanned software and 30 more templates;
  a tab left open across a hub update reloads itself instead of showing an error; turn the terminal on from the
  terminal itself; the project page leads with its environments.

## [0.1.0-beta.28] - 2026-11-24

- **Migration: choose what you move, see it verified, keep a safety copy.** The import starts with "What are you
  moving?" (source servers, projects or everything) and maps source servers to target servers on the same screen; a
  guided run can be scoped the same way (include/exclude). Warnings carry their fix or an explicit "accept and continue",
  enforced by the hub as well as the UI, and an image can be pinned to the source version in one click. The dry run ends
  on a green/amber/red result with time, data, downtime and rollback estimates. Before DNS moves, a verification report
  compares pages (by IP and Host), database row counts, volumes and env key names while the app runs on a temporary
  address, and a 7-day migration safety copy is kept out of prune.
- **Databases of any size, more engines, their config files.** The streamed dump lane is the default with no size cap,
  for the guided run and the plain importer alike; MongoDB (archive stream, password never on argv) and ClickHouse join
  PostgreSQL and MySQL/MariaDB with count checks. Custom `redis.conf`, KeyDB, PostgreSQL, MySQL/MariaDB and MongoDB
  config files move with the database, and a Configuration file card lets you view, edit and redeploy them.
- **More of Coolify comes across.** Services land in their Coolify project, www → apex redirects become redirect rules,
  and notification channels, shared variables, S3 storages, scheduled tasks, tags and members are imported as a
  selectable Settings section. "Read this Coolify" reads a Coolify host's database read-only through the agent (secrets
  only shown as present), keeps the inventory in the hub, and gives a copyable checklist to add every Coolify server.
- **Uptime Kuma and Beszel import.** Monitors from a Kuma JSON backup or SQLite database (read with a digest-pinned
  image), Beszel systems, alerts and channels; Cloudflare 520/522/525 responses are labelled as edge ↔ origin problems,
  and metric monitors gain load, temperature and network.
- **Notifications.** Matrix, Google Chat, Rocket.Chat, PagerDuty, Opsgenie, Zulip, Bark, Signal, SMS (Twilio) and Web
  Push join the existing channels; a channel can be created from a Shoutrrr/Apprise URL; rules route by category
  (uptime, deploy, backup, server, security, updates), severity and Telegram topic, with rate limits, dedupe and quiet
  hours; a weekly team digest summarises deploys, failures, backups and suggestions.
- **Servers.** Move a server (or many) to another team with a preview and blockers; turn terminal/files/swarm
  capabilities on or off in bulk, with defaults for new servers; liveness, capability and agent-version badges; one
  scroll area on long lists; no more "-1s ago". The server scan shows what runs on a host (containers, compose, PM2,
  CloudPanel, systemd, ports, vhosts) with icons. Host facts: cloud metadata IP, IPv6 kept separately, name optional
  (the hostname is used), updater container named `updater`, and remote agents update themselves in order after the hub.
- **Dashboard, teams and projects.** Cards show at most a few rows with "See all", problem servers first; noisy
  activity is grouped; hottest containers show the app name. Teams get a colour picker with a colour suggested from
  their icon (projects too), and danger actions move to a Danger zone. New teams start without a "Default" project,
  pickers are shared everywhere with "+ New project", and team badges and breadcrumbs appear on every view.
- **Setup and access.** Onboarding has Back, prefilled instance fields, a summary step, a team-name step, optional 2FA
  and email steps, downloadable/printable recovery codes and "sign out other devices"; an instance can require 2FA for
  owners and admins. The API tokens screen is a table with usage history, a ready MCP command and a warning when API
  access is off. GitHub connects in one click through the App manifest flow, and Git Sources is redesigned.
- **New: status pages, client portal, cost advisor, installable panel.** Public `/status/<slug>` pages with incidents,
  maintenance, RSS and email; a client role for a customer portal; server prices from the Hetzner API or a dated price
  table, per-app cost share, before/after bill and 14-day rightsizing with one-click Hetzner rescale; the panel installs
  as a PWA with push and quick mobile actions. Hub backup suggests an off-box target, a monthly restore drill and a
  dead-man check-in.
- **Fixes.** Sessions no longer end when several tabs refresh at once (a cross-tab lock and a short reuse grace window;
  real token reuse still revokes the family). The server page never shows a raw team id. Images are much smaller
  (multi-stage, slim, standalone builds), so updates download faster.

## [0.1.0-beta.27] - 2026-11-24

- **A Coolify import keeps its projects, and the review selects by project in one click.** The import now reads Coolify's
  project → environment tree (`/projects`, `environment_id` on each app and database), so every resource is placed in a
  Tugra project/environment named after its Coolify one (Shopfront / production) instead of the team default, exactly
  like a Dokploy import. The review screen shows **Include all / Exclude all** above the list and **Include / Exclude
  this project** on each project group, so taking one project out of a team is two clicks. An unreadable project list
  leaves resources in the team default and says so in the plan.

## [0.1.0-beta.26] - 2026-11-23

- **Connect a Git source once, use it in every team.** The instance owner can mark a GitHub App or Gitea-family source
  **Share with all teams** (Git Sources). Every team can then import and deploy the repositories it can see: the import's
  repo linking, app create/link, and the repo/branch pickers all accept a shared source; other teams see it read-only
  with an "All teams" badge. Only the instance owner can share or stop sharing (`PATCH /git-sources/:id/sharing`, `admin`
  scope for a token), and each change is audited.
  Linking a shared source to an app in another team is reserved for the instance owner or a manager of the source's own
  team; ordinary members of other teams see it read-only and cannot attach it to new apps (apps already linked keep
  deploying through it).

## [0.1.0-beta.25] - 2026-11-23

- **Servers behind a Cloudflare-proxied hub get their real IP, hostname and OS.** With the panel on Cloudflare's orange
  cloud, every agent connection reached the hub from a Cloudflare edge address, so a new server was recorded with
  Cloudflare's IP (wrong magic URLs, DNS hints and allowlists), and every server showed its agent container's id and
  Debian instead of the host. Now: the installer turns the verified CF-Connecting-IP mode on by itself when the panel's
  DNS resolves to Cloudflare (`--no-cloudflare-proxy` still turns it off); the hub never records a Cloudflare edge
  address as a server IP and repairs one already stored; the agent reads the host's hostname and OS from the Docker
  daemon and its interface addresses through a short-lived, read-only, capability-stripped helper on the host network
  (the agent's own image, nothing pulled); and a real public IPv4 always wins over a Tailscale/CGNAT `100.64/10` one.
- **Host facts are captured at install time, on the host.** The agent installer (and the hub installer for the local
  agent) records the host's hostname, OS and interface IPs (every global address, IPv4 and IPv6, Docker interfaces
  skipped) in `/etc/tugra/host-facts.json` before the agent container starts, so the hub knows the real server from the
  first connect; the agent refreshes the same facts at runtime and the hub keeps the full list of addresses.

## [0.1.0-beta.24] - 2026-11-23

- **The installer tells you what is in the way, and `install.sh --doctor` checks a host read-only.** The install used to
  print one line like "Port 80 looks busy". It now names who holds `80`/`443` (and the raw hub/web ports): the process from
  `ss -ltnp`, or the container behind `docker-proxy`, with specific advice for nginx, Apache, Caddy, CloudPanel, Plesk,
  cPanel, Coolify's proxy, another Tugra and anything else, naming the exact command and what it would take down; nothing
  is stopped or changed. It also reads the host firewall (ufw, firewalld, nftables, iptables) and prints the one-line command
  when `80`/`443` are blocked, explains that Docker-published ports bypass ufw, recognises the hosting provider locally
  (DMI, cloud-init, hostname; no network call) for Hetzner, AWS, Google Cloud, Azure, DigitalOcean, Vultr, Linode/Akamai,
  Oracle, Scaleway, OVHcloud, Contabo and generic KVM and says where its cloud firewall is, and flags a missing IPv6 or an
  AAAA record that points elsewhere. `./scripts/install.sh --doctor` (also `curl … | sh -s -- --doctor`) runs all of it on a
  fresh or installed host and adds the Tugra state: containers, the proxy and its routes on loopback, the certificate for the
  panel domain and the local agent, each problem with its fix; exit 0 when fine, 1 otherwise. It never changes anything,
  and neither does `curl … | sh -s -- --doctor`: the bootstrap then installs no git and fetches or moves no checkout (it runs
  the one the host has, or a throwaway copy). A blocked `80`/`443` is a red cross only for a host program that serves it
  (Docker-published ports skip INPUT rules), an agent that `Update agent` recreated outside compose is found, a firewall
  that cannot be read without root is reported as unknown, and a bring-your-own-proxy or raw-port install gets its own
  advice. The agent now logs `hub session on <url> established` on every successful connect, which is what the doctor
  reads. See [Troubleshooting](docs/install.md#troubleshooting).

- **Agents follow the hub when its address changes, and talk to it encrypted even on a bare IP.** The agent used to hold one
  URL fixed at install: an IP-mode hub meant plaintext `ws://<ip>/agent`, and setting, changing or removing the panel domain
  dropped the old route so every remote agent was stranded until re-installed by hand. Now each agent keeps an ordered,
  persisted list of hub endpoints (primary + fallbacks; rotation with backoff, primary first after every drop, survives
  restarts and self-updates) and the hub pushes it in a signed `hub_endpoints` message on connect and on every change. The
  panel-domain flow pushes the new address to all connected agents **before** the switch and keeps the old host and the IP
  route answering `/agent` until every agent reports the new address, you press **Stop waiting**, or 7 days pass; Settings →
  Panel domain shows "N of M agents moved to the new address" and which ones did not. Every endpoint must present the hub
  key pinned at enroll and prove it with a per-connection signature; in IP mode the hub serves `wss://<ip>/agent` with one
  persisted self-signed certificate, the add-server command carries its SHA-256 fingerprint (`--hub-pin`) and the agent pins
  the leaf. Plain `ws://` now needs an explicit `--hub-insecure` (existing installs keep working) and the UI warns about it.
  Agents that predate this keep working on their single URL. New owner-only `POST /instance/panel-domain/agents/release`
  (OpenAPI and CLI schema regenerated).

- **A plain install is reachable on port 80, and HTTPS needs no Cloudflare token.** Without `--domain` the panel now comes
  up on `http://<server-ip>/` through Tugra's own proxy (the same single-origin routing as a domain install), so a host
  that only opens 80/443 works out of the box and the URL is printed at the end of the install. An existing install keeps
  its own setup (stored `.env` values win; a flag-less upgrade never moves the panel), `--raw-ports` keeps the classic
  `:3000`/`:3001` layout, and a host whose port 80 is taken falls back to it with a note. `--domain` now provisions the
  panel's HTTPS itself by default (Let's Encrypt HTTP-01, no email required; `--no-auto-tls` or an occupied :80/:443
  keeps bring-your-own-proxy). Behind a Cloudflare orange-cloud proxy the installer no longer says a token is needed:
  HTTP-01 is tried first and, only if it fails, it explains SSL mode Full / Always Use HTTPS off; `--acme-dns-cloudflare`
  stays as an option. A re-run never moves an existing install: an IP-mode install whose proxy probe misses is left as it is
  (the raw-port fallback is only for the run that first enables IP mode), an install already served over https by its own
  proxy keeps it unless `--auto-tls` is given, and a cloud server whose interface address is private is told to pass `--public-ip`.
- **Set, change or remove the panel domain from Settings.** Settings → Instance → Panel domain (owner only) does what
  `install.sh --domain` did: it adds the domain's routes next to the current address, waits for the Let's Encrypt
  certificate, then switches the public URLs and recreates hub and web through the update helper, and only reports done
  once the new address answers from the server through the public DNS/proxy path. A certificate, startup or reachability
  failure rolls everything back with the previous address restored and the reason shown; a change the hub gave up on is
  never applied late, and a raw hub/web port still published on every interface moves to loopback with the domain. New owner-only
  `GET /instance/panel-domain`, `POST /instance/panel-domain` and `POST /instance/panel-domain/remove` (OpenAPI and CLI
  schema regenerated); the change is audit-logged.
- **The one-line install now installs the newest published release.** `curl … bootstrap.sh | sh` used to check out
  the development branch and, with no stable release published yet, fall back to building that unreleased code on
  the server. It now picks the highest release tag (stable over pre-release, numeric beta order) and its prebuilt
  images; `TUGRA_REF=main` still installs the development branch on purpose.
- **The Coolify import plan now says what the dry run used to hide.** Scheduled database backups (and the S3 target they
  upload to, by name only, never its keys) are listed as not carried, with a plan warning to recreate them in Tugra's
  Backups. Apps that are dead or crash-looping at the source (status and restart count) are named in the plan warnings and
  the preflight. A MinIO volume no longer shows as copied by the import (its data moves through Object migration), service
  host-path binds now need the same bind-mount acknowledgement as an app's, and source servers that report no operating
  system get a warning that it is only checked when the agent enrols.
- **Image cleanup and the disk check no longer misfire on a busy server.** A shell race could make the updater
  miss its own release images: cleanup then removed nothing and the disk check under-estimated the space an update
  needs. The same race could also mislabel a disk-full pull as a generic pull failure.
- **Discover & adopt never offers Tugra's own containers.** The install stack (hub, web, agent, updater and its bundled
  postgres/redis), the proxy, Tugra-run tunnels, helper containers and anything Tugra already manages are hidden from
  the scan, and adopting one directly (API, MCP or CLI) is refused before anything is renamed.

## [0.1.0-beta.23] - 2026-11-18

- **An in-app update can no longer leave the server half-updated.** Before anything is written or pulled, the updater
  checks free space on Docker's data root (and prunes old Tugra images first if short); if it still does not fit it stops
  with the numbers ("needs about X GB free on <path>, has Y GB") and touches nothing. The target images are pulled and
  verified BEFORE `.env` changes, and every `.env` write is atomic, so a full disk can no longer leave `.env` naming a
  version that never installed. A half-finished update (`.env` ahead of the running stack) is detected: "Update now"
  finishes it, or sets `.env` back to the running version if the target cannot be pulled, and Settings > Updates explains
  it with a "Finish update" button. A failed update always shows its cause. `install.sh` runs the same disk check and
  re-runs cleanly on a half-updated install. An install already stuck by an older updater is repaired once with
  `TUGRA_VERSION=<version> ./scripts/install.sh` (see docs/upgrade.md).

## [0.1.0-beta.22] - 2026-11-17

- **Out-of-band cloud access (Hetzner first).** For servers linked to a Hetzner Cloud server, the panel, CLI and MCP can
  power on, shut down, hard power off, hard reset, enable/disable rescue mode and open the provider console, even with
  the agent offline. Destructive actions need a typed server-name confirmation and are audited first; the rescue root
  password and console session are shown once and never stored. Existing servers can be linked by hand
  (`providerManualLink`; a hand-linked VM is never destroyed when the server is deleted in Tugra).
- **Coolify connect errors say what is wrong.** A Coolify 403 shows Coolify's own message and the single fix that matches
  it (add the hub's address to Allowed IPs, enable the API, use a whole-team token, a token no wider than its creator, or
  the missing ability). The import wizard shows the hub's public egress IP (`IMPORT_EGRESS_IP` overrides it).
- **Coolify apps with a custom container name prefix** are found by the freeze, inventory, cross-check and volume copy.
- **Security review of everything added since beta.17** (`docs/security/2026-11-review.md`): the updater refuses a queued
  target version that is not a plain version string, and package names ending in "-" (an apt removal) are refused.
- README roadmap updated through beta.21 in all eight languages.

- **Guided migration works against Coolify 4.7.5.** Checked against a live 4.7.5 instance:
  - Application containers named `<uuid>-YYYYMMDDTHHMMSS` (4.7) are found by the agent's volume resolution and by the
    freeze, inventory and cross-check steps; the old `<uuid>-<digits>` names still work.
  - The Coolify API client paces itself under Coolify's per-user limit (all of a user's tokens share it), waits out a 429
    `Retry-After`, and stops after repeated 401/403 so a bad token is not locked out.
  - Database and service start/stop treat "already stopped/running" as done, stops no longer trigger Coolify's Docker
    cleanup on the source, and the token needs the `deploy` ability (plus `read:sensitive`, created by a team admin or
    owner); the labels, hints and docs say so.
  - When a token cannot read build/start commands and other sensitive fields, the plan warns instead of carrying apps
    without them; locked (shown-once) variables are reported as locked, not as a token problem.
  - Static/SPA settings are read from the application detail, compose apps keep their per-service domains, the git
    provider comes from `source_type`, removed service members are skipped, and Valkey databases are carried as Valkey or
    refused with a clear reason.
  - Printed decommission commands skip control-plane containers the host does not have and include coolify-sentinel.
  - The migration lab has a Coolify 4.7.5 profile (rate limit, 400 on already stopped/running, ISO container names).

## [0.1.0-beta.21] - 2026-11-17

- **Reboot a server from the panel, and see that everything came back.** The server's Maintenance tab has a Reboot card
  (now, or scheduled up to 7 days ahead) with an impact preview (containers and domains briefly unavailable, a warning when
  the server hosts the Tugra hub) and a typed server-name confirmation; the Server patching "reboot required" banner links
  to it. After the reboot Tugra verifies on its own that Docker is up, every container that was running came back (healthy
  if it has a healthcheck), every routed domain answers through the proxy and the reboot-required flag cleared, then shows
  a per-item report and notifies (server_reboot_verified / degraded / failed). Things already down before the reboot are
  reported as such, not blamed on it. A scheduled reboot that missed its time while the hub was down is never run late.
  Reboots stay manual: nothing reboots automatically. Also in the CLI (`tugra servers reboot`, `reboot-status`,
  `reboot-cancel`) and MCP (`reboot_server`, typed confirmation required).

- **Server patching explains Ubuntu's phased updates.** Packages Ubuntu is rolling out gradually are no longer counted as
  pending: they appear in their own section ("installs automatically when this server's turn comes") with an Install now
  button for one package, Update all never claims them, and the result says "deferred by Ubuntu's phased rollout" instead
  of the generic "may be held back".

- **In-app updates keep the install's git checkout clean.** After applying a release's compose file and scripts, the updater
  moves the checkout to the release tag when the files are byte-identical, so `git pull` and `git checkout <tag>` work
  again. Real local edits are backed up, reported and never discarded; local commits are never orphaned. `install.sh`
  re-runs on such a checkout proceed, and `install.sh --sync-checkout` repairs one the updater could not clean.

## [0.1.0-beta.20] - 2026-11-17

- **Server patching survives a container-engine upgrade.** "Update all" and single-package updates now run the package
  manager on the host as a transient systemd unit (`tugra-patch-<id>`), outside the container that starts them, so a
  docker-ce/containerd upgrade restarting Docker no longer kills the update half-way and leaves the engine half-configured;
  the panel re-attaches to the running unit when the agent reconnects and shows its full log. A check is read-only: an
  interrupted dpkg is reported as its own finding (with whether the container engine is involved), never repaired
  silently, and an update that would restart Docker asks first. Hosts without systemd refuse engine packages from inside
  the container. Patch audit entries are written when the run starts.
- **Traefik always routes through the proxy network.** The proxy runs with `--providers.docker.network=tugra-proxy` and every
  routed container carries `traefik.docker.network=tugra-proxy`, so an app or compose service attached to several networks
  no longer hangs after a Docker restart because Traefik picked an IP on a network it is not on. Existing proxies are
  recreated once on their next reconcile.
- **The updater cleans up and catches up.** After an update, Tugra's own release images older than the previous release are
  removed (`TUGRA_PRUNE_IMAGES=0` keeps them; the installer offers `--prune-images`). The local agent is pulled by its
  per-platform digest from the signed manifest, which also works on Docker's containerd image store. An updater that
  predates self-refresh is recreated on the release image by the hub through the local agent, and the panel shows the
  updater's version.
- **Docker cleanup runs like Coolify's.** Besides the daily 03:00 run, a server whose disk passes its threshold (default 80%)
  gets an extra run at most once an hour; new servers are scheduled within minutes, and servers that were never configured
  are switched on while an operator's explicit "off" is kept. The server page shows what cleanup deletes and what it never
  deletes.

## [0.1.0-beta.19] - 2026-11-17

- **Compose services come back after a Docker restart or a reboot.** Every compose member that sets no restart
  policy (App Store templates, pasted and git compose stacks, previews) now gets `restart: unless-stopped` through
  Tugra's override file; an explicit `restart` (including `"no"`) and init/one-shot members are left alone. Running
  stored-compose services are healed with `docker update --restart unless-stopped` within about 15 minutes, without a
  redeploy or a restart.
- **App logs open at once.** A compose app's Logs tab streams its main service immediately (the picker still
  switches), and the app header and crash timeline follow a container that comes back within seconds; a stopped
  container no longer shows a stale "Unhealthy".
- **Server patching confirms and refreshes.** After "Update all" or a single package the panel re-checks on its
  own, clears applied packages and reports how many were updated; when the update restarts Docker it waits for the
  agent to reconnect instead of leaving the old list on screen.
- **No false SSL errors for http-only domains.** Domains served without TLS (such as sslip.io app domains) are shown
  as "HTTP only" and no longer listed under Needs attention; a domain that should have a certificate still is.
- **The in-app updater updates itself.** After every update the updater sidecar is recreated on the new release image
  (it used to stay on the version it was installed with), and an updater left behind catches up when it starts.

## [0.1.0-beta.18] - 2026-11-17

- **Guided migration runs from Coolify (preview).** One resumable, observable, abortable run now chains what the
  manual runbooks did step by step: preflight, config import, environment remap, dark deploy, data seed, freeze, final
  data copy, TLS pre-issue, verification, DNS prepare, cutover, an observe window and finalize, plus an optional
  decommission of the source for takeover runs. Each step has gates you can read, typed approvals at the freeze and at
  the point of no return, and an abort that hands authority back to Coolify until that point. Runs survive a hub
  restart and pick up where they stopped. Start one from the import wizard ("Run guided migration"), the new
  **Guided migrations** pages, `tugra import run ...`, the `migration_run_*` MCP tools or `/migration-runs`. The
  point-of-no-return approval is refused over MCP. Always start with a dry run: it writes nothing outside its own run
  rows. The engine is covered by tests against in-memory fakes; it has not yet been driven against a live Coolify
  fleet, so read the verification status in `docs/runbooks/guided-migration.md` first.
- **PostgreSQL 18 databases keep their data across a container recreate.** PostgreSQL 18 stores its cluster under
  `/var/lib/postgresql/18/docker`, outside the path Tugra mounted, so the data of a Tugra-provisioned PostgreSQL 18
  database lived in an anonymous Docker volume. New PostgreSQL 18 databases now mount their data volume where the cluster
  lives. Existing PostgreSQL 18 databases keep working: their anonymous volume is re-attached on every recreate, and the
  database page shows a warning with the remedy (back up, restore into a new database, switch the apps over). Point-in-time
  restore now works for PostgreSQL 18 targets.
- **Guided migration fleet readiness.**
  - Data: the streamed dump restores into PostgreSQL 18; compose-service volumes (search indexes, converter state) copy
    through the streamed lane with resume; a slow link no longer loses a part's lease; a measured link speed
    (`--speedtest-mib`) feeds the per-host window estimate.
  - Gates: VERIFY, CUTOVER and OBSERVE treat apps already unhealthy at the source as pre-existing warnings while a new
    failure still fails; DATA_FINAL of the host-loop runner names a dead host; the downtime estimate includes builds,
    starts, health checks, certificates and the bytes crossing the hub twice, and the FREEZE approval shows every term; a
    write gap longer than the accepted minutes needs an explicit attestation at FREEZE; a plan with object-storage
    dependants and no object migration stops at DATA_SEED unless the policy is external.
  - Services: DEPLOY_DARK starts the services dark apps depend on first (`serviceStart`); VERIFY lists uncopied service
    volumes as not migrated.
  - Import: Coolify watch paths, static sites, redirect mode and custom `redis.conf` are carried or reported; env values
    pointing at an unresolved Coolify container are flagged; the host inventory records image digests and pins
    floating-tag apps; `unlistedDbPolicy: carry` moves unlisted PostgreSQL, MySQL, MariaDB, Redis, KeyDB and Dragonfly
    containers into new Tugra databases.
  - Operations: PREFLIGHT checks free disk and backups on every target server and flags the control-plane host, flaky
    hosts and very new OS releases; decommissioning the Coolify control-plane host waits for every other run of the
    same source; a campaign report page and `tugra import run report --campaign <name>`; held workers and source server
    names in the panel.
  - Known limits: dumps carry data and schema but not roles, grants or MariaDB stored routines (Tugra creates its own
    owner); verify those by hand where an app relies on them.
- **A streamed database dump survives a hub restart or a stalled link.** The migrator now drains the dump client into a
  bounded on-disk spool (an anonymous Docker volume on the source host, removed with the migrator; `--dump-spool-mib`,
  default 8192) so a paused upload no longer trips MariaDB/MySQL's write timeout ("Lost connection to server during
  query"). A failed or diverged volume run releases its lease at once, so the printed remedy (`--reset-volume`, a rerun)
  works without waiting, and a failed dump reports the client's own error.
- **Container health no longer fails every minute on a server with no containers.**
- **Guided migrations for real multi-host Coolify fleets.** A run can now span several source servers: a server map
  places each source server on a Tugra server, an unmapped source server stops the run instead of landing on the
  default one, and the one-live-run-per-server rule and the typed point-of-no-return approval cover every target
  server. Runs can be grouped into campaigns, with a roll-up on the run list.
  - New `coolify-host-loop` source runner: the hub prints one script for the Coolify host that reaches each source host
    over Coolify's own per-server SSH keys, starts the migrator (and optionally the freeze) on each, resumes safely when
    re-run and reports per-host status. A host inventory compares `docker ps` and volumes with the Coolify API;
    unlisted database containers and orphan volumes block until the owner decides. Bind-mount sizes come from `du` and
    unmeasurable sizes are reported as unknown, never zero. Each host is probed for hub reachability and request-size
    caps.
  - Fail-closed owner policies: object-storage dependants (hold, mirror or external; default hold), an accepted write
    gap (default none), workers without a domain (held stopped until after the cutover by default), unlisted database
    containers and orphan volumes (default block).
  - The source Coolify version is recorded and checked: older than 4.1.2 blocks, newer than 4.7.5 asks for an
    acknowledgement.
  - Safety: the source's health is recorded before anything changes, so the post-cutover crash watch ignores apps that
    were already failing; push-to-deploy stays off until the point of no return; floating image tags are flagged and
    image apps are pinned to the digest the source runs; `earlyBuild` builds images before the freeze, and
    `deployConcurrency` caps builds per server.
  - Large databases: PostgreSQL, MariaDB and MySQL databases whose dump is over the 256 MiB artifact cap, or that cannot
    be copied as files (PostgreSQL 18 layouts, for example), stream through the relay as a dump with no size cap and
    are restored without spooling (opt in with large databases set to `stream-logical`). The lane is chosen from the
    measured dump size, and the downtime estimate includes it. New migrator flags `--measure-dbs`, `--measure-dump`
    and `--measure-dump-below`.
  - Import and env rewrite: services get private aliases and their hosts are flipped at cutover, Coolify custom
    `*.internal` aliases are carried, PostgreSQL copies can serve TLS when the source expected it, and cross-server
    references are reported for a manual fix instead of being rewritten to a name that cannot resolve.
  - Cutover: only hosts that depend on object storage are held back, one target server flips at a time, and manual DNS
    and the HTTP-01 gap are decided per host (an exact-record checklist, per-host confirmation, "leave this host out"),
    so one host the customer cannot change no longer stalls the run. The same-host proxy swap refuses the Coolify
    control plane's own box and takes the ports back if Coolify restarts its proxy. Git apps behind a moved host get a
    webhook-repoint warning.
  - Panel, CLI (`tugra import run create --map ...`, `--campaign`, policy flags, `command --kind`) and MCP surfaces
    for all of the above.
- **Migration lab.** `scripts/lab/` and the `Migration lab (vx)` workflow run the real Go migrator against a real
  hub, agent and the alpine busybox extractor (scenarios L0-L8: dry run, streaming, interrupt and resume, hub restart,
  tar fidelity, Postgres, memory, relay seats, throttling) plus fleet-shaped scenarios L9-L14 (multi-GB PostgreSQL 17
  and 18, MariaDB over the dump cap, a bind-mounted MinIO, running sources, Coolify 4.1.2 discovery, an Ubuntu 26.04
  userland). Nightly and on demand. Runbook:
  `docs/runbooks/migration-lab.md`.
- **Migrator memory.** Member buffers are allocated once and reused, and the Go heap limit is set below the
  container's memory limit so the garbage collector works before the kernel kills it. The migrator also reports source row and key
  counts during `--verify` and splits that report so a large fleet stays under the hub's request size limit. Two
  migrators on one docker host no longer remove each other's live helper containers at start.
- **The in-app updater applies releases that change the compose file or the installer scripts.** "Update now" no
  longer needs `git pull && ./scripts/install.sh` for those. Each release publishes its compose file and scripts with
  a separately signed per-file hash list, committed to by the signed update manifest (`hostFilesDigest`). The updater
  verifies the signature and every hash, checks that the scripts parse and the new compose is valid against your
  `.env`, backs up the files it replaces to `backups/host-files-*`, swaps them atomically, and restores them if the
  pull, recreate or health check fails. Your `.env` is never touched, and an images-only release takes a fast path.
  A release that changes services other than hub, web, agent and the updater, or needs a new `.env` setting, still
  asks for the installer. Your checkout needs one `git pull && ./scripts/install.sh` to gain this.
- **Swarm deploys survive a hub restart.** Queued deploys and deploys still building are re-queued and run once a
  cluster manager with a live agent connection is reachable (a backup manager is used when the primary is gone),
  and a rollout already handed to the manager is re-adopted from the agent's command journal, never re-sent,
  including Swarm's own auto-rollback outcome. Needs an agent that keeps the command journal.
- **Correct client IP behind proxies and Cloudflare.** The web server guards forwarded headers on the raw socket, so a
  client-supplied `X-Forwarded-For` or `CF-Connecting-IP` can no longer reach the hub. New opt-in Cloudflare mode
  (`HUB_TRUSTED_PROXY_CLOUDFLARE=true`, installer `--cloudflare-proxy`) uses `CF-Connecting-IP` only when the hop
  Traefik saw is a published Cloudflare edge range and fails closed otherwise. Refresh the vendored ranges with
  `node scripts/refresh-cloudflare-ips.mjs`, or add ranges with `HUB_TRUSTED_PROXY_CLOUDFLARE_EXTRA_CIDRS`. The web
  container now starts through `server.mjs` with `NODE_ENV=production`.
- **"Sign in with GitHub" works on the raw two-port install.** When web and hub are on different ports or hosts, the
  OAuth callback is served by the web origin at `/api/auth/oauth/github/callback`; open the panel at exactly
  `WEB_PUBLIC_URL`. Each login is bound to the browser that started it with a short-lived httpOnly state cookie.
  **Action needed** if you registered `<hub>/auth/oauth/github/callback` on a two-port or split-host install:
  register the web-origin URL, or set `GITHUB_OAUTH_CALLBACK_URL` to the old one. `--domain` installs are unchanged.
- MCP `import_plan`, `import_apply` and `import_mapping_resolve` accept `dbDataModes` (PostgreSQL physical volume
  copy), validated like the REST body.
- `tugra-cli` is versioned with the core, and CI fails if the two drift. `.env.example` documents the
  `TUGRA_TELEMETRY*` settings, `.nvmrc` is 22, and the README roadmap is current in all eight languages.

## [0.1.0-beta.17] - 2026-11-15

- **"Update now" shows what it is doing.** Settings → Updates has a four-step progress view (queued, pulling,
  recreating services, reconnecting and verifying the version) with an elapsed timer and the target version, and
  a Reload button once it finishes. "Check for updates" and saving the update settings now confirm with a toast.
- **No more raw "Failed to fetch" while the hub restarts.** A network failure or proxy 502/503/504 now reads
  "Hub is restarting or unreachable", an amber banner watches for the hub to answer and refreshes the page data,
  identical error toasts within two seconds show once, and the enroll-token re-issue and "Log out everywhere"
  buttons report failures instead of hanging.
- **Clicks now answer for apps, databases and the rest.** Volume Restore asks first, shows "Restoring…", locks every
  Restore button while it runs and toasts start and finish (it can no longer fire twice); backups, monitor checks,
  channel tests, swarm form/join/add-manager, license activation, environment moves and the tunnel and DNS-01
  switches end in a named toast; cutover Prepare, Check, Lower TTL and Finalize show a spinner and report counts;
  regenerating or removing a deploy key is confirmed and Copy says "Copied"; deleting a token, source, registry,
  credential, variable, saved view, project or team names what went; the Home sheet reuses the keyed Restart,
  Start and Stop toasts.
- **Updates reach beta testers.** Signed update checks are now on by default (hourly and whenever the panel is
  opened; `--no-update-checks` or `TUGRA_UPDATE_CHECKS=0` opts out, `UPDATE_CHECK_INTERVAL_MIN` tunes the interval),
  the release channel follows the running build (a beta hub tracks beta, shown as "Automatic (Beta)" in Settings →
  Updates; pin Stable or Beta to override, and an existing hub left on the old default switches to automatic), the
  card records when it last checked and why a check failed, and auto-update now applies the next beta of the same
  series as well as stable patch releases. Beta → stable and minor/major still wait for you. Hubs on beta.16 or
  older take this one upgrade manually (`git pull && ./scripts/install.sh`).
  The card also shows how often checks run and disables "Check for updates" with an explanation when checks are
  turned off for the deployment.
- **Restart, Start and Stop now say what they did.** A restart finishes with the app still "Running", so the
  click looked like nothing happened; each lifecycle action now ends in a named toast ("Gitea restarted.") or an
  error toast, never silence.
- **Server page actions now confirm themselves.** Proxy start, stop and restart end in a toast, network settings and
  proxy dynamic-config saves say "Saved", the Cloudflare Tunnel connect and disconnect show progress and a result,
  and the proxy refresh icon spins and has the right label. "Update agent" shows a restarting state until the new
  version reports in, then toasts it. OS patching toasts when an apply finishes (or fails), flags a pending reboot,
  and the per-package Update button shows its own loading state.
- **Sidebar footer is two short rows and the scrollbars follow the theme.** Sponsor is a small distinct pill,
  What's new and Documentation are icon buttons beside it, and Log out and Collapse share a row, so the
  navigation above keeps its room (five stacked rows before). Scrollbars everywhere are thin and tinted from the
  theme tokens instead of the browser's grey default.

## [0.1.0-beta.16] - 2026-11-15

- **Settings → Appearance: make the panel look the way you like.** A new tab holds per-user, browser-local choices:
  colour theme (Light, System, Dark, or Custom with Tugra Gold / Slate / Forest / Rose presets plus accent and
  surface-tint pickers), UI scale (80 / 90 / 100 %, always 100 % on phones), page width (Full or Centered),
  navigation style (Default or a Floating framed sidebar), a 3D or Flat style, and "Your time + UTC" for chart
  tooltips and deployment timestamps. Everything is applied before first paint, so a reload never flashes the defaults.
- **Deployments show progress and readable logs.** RUNNING and QUEUED deployment rows (list and detail header) now
  carry a spinning icon, and build/deploy logs tint ERROR and WARN lines the same way the live container logs do
  (the text is untouched, so copy still yields the original log).
- **Apps and Projects lists can be sorted, and tags filter.** A sort bar (name, status, project for apps; name,
  resources, created for projects) toggles direction on a second click and is keyboard-operable. Tag chips on the
  apps list are now buttons that filter the list to that tag (the app name remains the link into the app), and a
  project's environment resources get the same tag filter bar.
- **API tokens show expiry and can be renamed or rotated.** Each token lists when it expires, with an amber "N days
  left" badge at 14 days or fewer and an "Expired" badge once past; tokens can be renamed inline and rotated (the
  new secret is shown once, the old one stops immediately) from the existing endpoints, and the create form takes an
  optional expiry in days.
- **Patching warns before restarting the container engine.** When the pending updates include `docker-ce`,
  `containerd.io` or `runc`, the server's patching card says applying them restarts Docker and with it every app
  and database on that server.
- **"Disabled" is visible on scheduled tasks and per-volume backup policies.** Switched-off rows now carry a
  Disabled badge instead of relying on an unchecked box or muted text.
- **What's new, Documentation and Sponsor in the sidebar.** Three links above Log out: the GitHub release notes of
  the running version, the in-repo docs, and the sponsor page.
- **The running version is always in view, and the logo goes home.** The sidebar logo is now a link to the
  dashboard, and the running version (`v0.1.0-beta.N`) sits under the product name — in the logo's tooltip when
  the sidebar is collapsed. Every signed-in member sees it, not only the owner: a new session-guarded
  `GET /api/v1/instance/version` returns the version, channel and whether a newer release is published (no
  preferences, and nothing for anonymous visitors).
- **"Update available" is shown to every member.** The top-bar pill no longer hides from non-owners; for them it
  is a status whose tooltip says the instance owner applies updates from Settings, while the owner's pill still
  opens the Updates card.
- **App header: the Restart (and Start) icon is visible again.** The icon's amber/green tint was painted on the
  gold primary fill and vanished. A tinted icon now applies only on quiet (ghost) buttons; on a solid fill the
  icon keeps the fill's contrast colour.

## [0.1.0-beta.15] - 2026-11-15

- **Migrator: a volume-mode Postgres is no longer dumped by the database arm.** With `--arms all` the database row of a
  Postgres set to the physical volume copy is left to the volume arm (before, it was dumped, uploaded and refused by
  the hub on every run, or reported `not-running` and made the run exit partial). With `--arms databases` it is
  reported `skipped` with reason `volume-mode`; a hub refusal of the logical route now also reads `volume-mode`.
- **Cutover certificate seeding no longer overwrites a large target `acme.json`.** A target proxy store bigger than one
  agent command result (about 48 KiB) used to be read back cut off, treated as empty and replaced, losing the ACME
  account and every certificate already issued there. The store is now read in verified chunks (length and sha256
  checked, up to 2 MiB), and any truncated or inconsistent read stops the seed with nothing written; the proxy is still
  recreated.
- **Cutover: apps and databases moved by the streamed volume copy are no longer "stateful" forever.** The plan now
  counts a finished streamed volume copy (an app's volumes, or a volume-mode Postgres) as its data being moved, so the
  flip no longer demands the data-risk acknowledgement and keeps auto-revert for them.
- **Cutover certificate transfer: staged hosts come from the certificate itself.** The `sans` list sent by the
  migrator is no longer trusted or stored; the hosts of a staged certificate (and what gets written into the target's
  `acme.json`) are taken from the certificate's own names only, each checked as a valid hostname.
- **Import wizard: "Review & rename" now carries what you chose on the plan step.** Environment-variable acknowledgements,
  per-service choices (skip, rename, placement, volumes) and the PostgreSQL "Volume copy" modes were dropped when you
  continued into the review step, so acknowledged apps were skipped as blocked, a skipped service was imported anyway,
  and a plan with a Volume-copy database was refused as changed. They are now sent with both the preview and the apply,
  and Continue stays disabled while an acknowledgeable blocker is open or a service has no target, like the one-click
  apply. The mapping preview also treats an acknowledged item as importable (its project and environment are created
  and it lands there), the mapping hash now covers the acknowledgements, a plan hash no longer depends on the order the
  data modes were toggled in, and the MCP `import_apply` tool accepts `acks`.
- **Backup destinations: the encryption test no longer fails at random on a fresh agent.** The test's encrypt and
  decrypt gpg processes run at the same time and both tried to create the gpg home on first use; on an agent that had
  just started (or self-updated) one of them could die with `can't create directory '/root/.gnupg': File exists` and
  the destination showed an encryption failure. The gpg home is now created before the pair starts. Backup and
  restore scripts run a single gpg each, were never affected and are unchanged.
- **App moves: the preflight now measures the target host, not the agent's container.** Free space and the device id
  of the docker root (the daemon's real `DockerRootDir`) and of the staging disk are read through a throwaway
  container with the host path bound (the helper image, or the agent's own image when the helper is not on the host
  yet), so a target whose staging dir and docker root share one disk is sized with the shared-disk rule instead of the
  weaker two-disk one. Ports in use on the target are listed from the host's network namespace the same way (netstat,
  else `/proc/net/tcp`), so host listeners such as sshd, DNS or a host nginx now count in the port-conflict check and
  host-port reallocation; before, the list was always empty. If the ports cannot be listed the preflight fails with
  `probe_failed` instead of assuming none are in use. The probe still never pulls an image. Unknown device ids are
  sized as one shared disk (the stricter rule).
- **Changed (behaviour): Coolify imports are strict about environment variables.** The plan now reports, per app and by
  NAME only (never a value), the variables an import cannot carry: unresolved or unexpanded shared variables, Coolify
  magic variables, and names that are not valid environment keys. Each is a blocker you can acknowledge (per app, or
  all at once) to create the app WITHOUT those variables; until then the app is not imported. A Coolify API token that
  cannot read variable values (no `read:sensitive`) is one non-acknowledgeable blocker per app instead of silently
  importing apps with missing variables. Preview-environment variables are counted and listed as not imported. The apply
  request takes an optional `acks` list (existing API, CLI and MCP callers that omit it now see these blockers; the
  acknowledgement is the escape hatch). Dokploy and local imports are unchanged. An env value that still points at an old
  Coolify service host (for example MinIO) is now listed for review in the env-remap preview instead of staying silently
  unchanged.
- **Changed (behaviour): imported git apps are linked by repository visibility.** The old rule "link when the team has
  exactly one installed GitHub source" is gone: it could link an App that cannot see the repository. Each git app is now
  matched against the connected GitHub Apps (and Gitea/Forgejo/Codeberg tokens) that can actually see its repo, keyed by
  the repo URL host, so https repositories link too. Zero or several matches leave the app unlinked and listed (recoverable
  with Link now / `POST /import/operations/:opId/git-links/relink`). SSH repositories that a connected GitHub App covers are
  created as their https twin; the others keep their generated deploy key, whose public key is shown on the import
  timeline. New: `POST /import/git-links` (preview before apply), the "connect GitHub once, link N apps" panel, a `git.hosts`
  list in the import preflight (GitLab/Bitbucket hosts are reported as unsupported, never linked) and `tugra import git-links`.
- **Object migration (MinIO / S3).** New `Object migration` screens, API (`/object-migrations`) and `tugra objects` commands
  mirror buckets between two S3-compatible stores. The TARGET server's agent runs `mc mirror` in a detached helper
  container of its own image (the pinned, sha256-verified `mc` release is now vendored into the agent image; see NOTICE),
  so the data never passes through the hub. Seed is live and copies missing keys only; the final pass (after you stop the
  writers, with an explicit acknowledgement) overwrites changes, and deleting extra destination objects is off by default
  behind its own acknowledgement. Verification compares keys and sizes (`mc diff`); it is not a content-hash check.
  Object versions, IAM users and keys, replication, notifications, SSE keys and object lock are not carried.
- **Coolify services import as stopped compose apps.** Each Coolify service (Meilisearch, MinIO, Gotenberg, SigNoz,
  Beszel, cloudflared, your own compose stacks) becomes one stopped Tugra compose app built from the service's own compose
  file; nothing is deployed. Secrets are carried, never regenerated. Named volumes are declared (a host folder bind
  becomes a named volume), `container_name`, published ports and `coolify.*` / `traefik.*` labels are stripped and
  reported, members that need the Docker socket or other host access are dropped, and config files kept next to the
  compose become config mounts when the token can read them. The review screen shows a per-service verdict, members,
  volumes, domains and variable names (never values), with per-service choices, and the timeline ends with a post-import
  checklist. An internal-only service joins a private network under a stable alias: a new `PUT /apps/{id}/compose-networks`
  attaches a compose service to a hub-owned network (one additive migration). Service data is still copied by hand.
- **SSL/DNS cutover for imported apps.** A new cutover step in the import wizard (and `tugra import cutover <opId>`)
  moves each imported hostname through *certificate ready, DNS at source, switched, verified*: it checks the app
  through the Tugra proxy (Host header + SNI at the server IP), switches Cloudflare records in paced batches
  (5 hosts, 30 s apart, target TTL 60 s, proxied kept, SSL mode checked) with a rollback ledger, verifies after the
  switch and reverts only on request (auto-revert is off). Coolify-generated hostnames and tunnel-routed hosts are
  excluded/blocked, a stateful app needs an explicit `acceptDataRisk`, and the steps to stop the source app are
  printed (the Coolify token is read-only). It does not promise zero downtime; see `docs/runbooks/cutover.md`.
- **Per-host DNS-01 for custom domains.** A new app domain option issues the certificate with DNS-01 per host (no
  wildcard) so it exists before DNS points at the server. A server can reuse a team Cloudflare DNS credential for its
  DNS-01 resolver (`tugra servers dns-credential`); the token is copied, so re-apply it after rotating the credential.
  Existing apps' deploys and labels are unchanged.
- **Opt-in `--certs` for the migrator.** `migrate --certs` also copies the source proxy's ACME certificates for the
  op's hostnames (private keys travel to the hub, are encrypted at rest and purged after they are applied to the
  target proxy's own `acme.json`; the ACME account key is never sent). Off by default.
- **Dependencies.** The glob override moved to 14 (minimatch 11), clearing two dev-tooling advisories (minimatch
  GHSA-g3hv-75wg-m249, glob GHSA-3g3m-2fjr-6pw4). The vite lock was refreshed to 8.3.8. No runtime behaviour change.
- **Updater.** The pre-update restore point now refuses to start when the backup directory clearly lacks free space for
  the dump (nothing is changed).
- **Security.** X-Forwarded-For entries from a trusted proxy are now validated as IP addresses (a malformed value is no
  longer recorded as the client IP or matched against the allowlist). New opt-in `HUB_TRUSTED_PROXY_STRICT=true` trusts
  only `HUB_TRUSTED_PROXY_CIDRS` peers; off by default.

- **Streamed volume copy for the Coolify/Dokploy migration.** The one-click migrator has a volume arm
  (`--arms volumes|all`) that copies a stopped source container's declared volumes to the target in resumable ~128 MiB
  parts through the hub's memory relay: no size cap, no hub disk, owner/group/mode preserved, resumable by part (a
  changed source is `volume-diverged`, never overwritten), `--dry-run` inventory with the target's free space,
  `--stop-source` (only that container, restarted on failure), `--speedtest-mib` (measures the real link before a window is chosen) and explicit `volume-not-migrated` exclusions. A
  PostgreSQL database can opt into a physical **Volume copy** data mode behind strict gates (same image and major,
  credentials carried, data at the volume root, never-started destination); the dry run reports the image, major and
  mount so the answer is known before any window. New Import wizard panel, `tugra import volumes`, hub env
  `MIGRATION_VX_*`, `MIGRATION_RELAY_CONCURRENCY` and `MIGRATION_TOKEN_MAX_LIFE_HOURS`. Limits: one hub, device nodes
  refuse the copy, xattrs/ACLs/capabilities/sockets are not copied, compose/service volumes are out of scope. The
  existing database dump path, the hub-staged upload and app moves behave as before; the migrator image installer
  now sets `TUGRA_SELF_IMAGE` and caps a volume run at 768 MiB.

- **Dokploy in the Import wizard.** The wizard has a source picker (Coolify or Dokploy); the URL, key and hint
  wording follow the source, and the same source is used to connect, preview and apply.
- **The import preview lists what is not carried over.** Per app, a collapsed "What isn't carried over" list names the
  fields the source has that Tugra does not carry (field names and fixed reasons, never values), including a warning
  when a Coolify app was gated by HTTP basic auth, which now imports ungated. The apply timeline shows what each app
  could not carry and what was applied.
- **Changed (behaviour, new imports only): Coolify imports carry custom container labels and the inline Dockerfile.**
  Coolify imports now carry the app's custom container labels (labels in reserved namespaces such as `traefik.*` are
  dropped and named in the timeline; a dropped access-control middleware label is flagged for review) and, for
  Dockerfile apps with a repository, the inline Dockerfile text. It affects only new import operations: apps that were
  already imported and existing rows are never rewritten (the executor skips DONE tasks). Imported apps are created
  with `deploy:false`, so labels and the Dockerfile take effect only at the first deploy. Each setter is best-effort:
  a failure is reported on the task, never thrown. The token hint now notes that labels and Dockerfile text are read
  at apply time (needs `read:sensitive`).

- **Rotate the secrets encryption key from Settings without restarting the hub** (data keys wrapped by `SECRETS_ENCRYPTION_KEY`). Existing installs are unchanged until an owner rotates. Settings → Instance → Secrets encryption key → **Rotate key** makes a new random data key active immediately (no `.env` edit, no restart), starts the re-encrypt job by default, and lists every key with how many secrets it still protects; a replaced key can be **retired** once nothing uses it and **restored** later. The data keys live in Postgres only wrapped under your `.env` passphrase, so a database dump alone still decrypts nothing, and `SECRETS_ENCRYPTION_KEY` stays the root of trust (it is not rotated by this; two-factor recovery codes, hub-backup `.gpg` files and file-transfer / import signatures still follow it). This supersedes the "(the hub restarts twice)" description of the earlier rotation for data keys; changing the `.env` passphrase itself is still the manual restart flow, and the hub now re-wraps its data keys under the new passphrase automatically at boot. New owner-only endpoints `POST /instance/secrets-key/rotate`, `POST /instance/secrets-key/keys/{keyId}/retire` and `.../restore`; `GET /instance/secrets-key` gains the key list (additive).
- **Rollback caveat for rotated keys.** After the first rotation, a Tugra release that predates the key ring cannot read values stored under a data key. Before rolling back to an older release (or relying on `update.sh` recovery across such a version), use **Back to .env key** on the same card and let the re-encrypt finish (the card then shows the downgrade is safe).
- **Changed (behaviour): post-cutover soak is on by default for new apps.** New apps now default to a 30-second post-cutover soak on zero-downtime rolling deploys: the previous version is kept for 30 s and restored automatically if the new one fails 3 health checks in a row. Existing apps are unchanged (still off unless you set it); set 0 in Deploy settings to turn it off. Imported apps count as new. PR previews and compose/swarm apps are excluded. Each eligible deploy, and each fleet-rollout wave per app, takes about 30 s longer and holds the app's deploy slot for that time; a revert restarts the previous container (brief downtime). A soak-enabled app's first deploy no longer waits out the window.

- **Changed (behaviour): backup destinations are encrypted by default.** `POST /backup-destinations` (and the CLI and
  MCP tools that call it) without `encryptionEnabled` now creates an AES-256 (gpg symmetric) encrypted destination, S3
  or LOCAL. Send `encryptionEnabled: false` to opt out; an explicit `false` is honoured and audited as unencrypted. The
  web form already defaulted on. Existing destinations are unchanged. The implicit "server disk" path (no destination
  chosen) is still unencrypted.
- **Changed (behaviour): the create response carries a one-time `recoveryKey`.** The plaintext data key is returned
  exactly once, by the create call (`Cache-Control: no-store`), and is never returned by `GET`, never logged and never
  audited. The web app shows it in a "save this key" dialog with copy and download.
- **Changed (behaviour): deleting an encrypted destination is guarded.** `DELETE /backup-destinations/{id}` returns 409
  while the destination still has successful database, volume or base backups, because deleting it destroys the key
  they need; pass `?discardBackups=true` to confirm. Deleting a destination now also clears the app volume-backup and
  hub-backup pointers (it already cleared databases), in one transaction.
- **Changed (behaviour): an enabled volume schedule needs an interval or a cron.** `PUT /apps/{id}/volume-backups/config`
  with `enabled: true` and neither now returns 400 instead of silently never running. The destination must belong to the
  app's team. Existing stored schedules are untouched.
- **Fixed: LOCAL-type encrypted destinations stored volume backups in cleartext.** Volume backups resolved a LOCAL
  destination without its encryption settings. Backups now go through one shared destination resolver (also used by
  database and hub backups) that fails closed when encryption is on but the key is missing, never running gpg with an
  empty passphrase. Volume restore decides decryption by the `.gpg` suffix, so cleartext backups written before the fix
  keep restoring, and an encrypted LOCAL volume backup is written to a `.part` file and renamed.
- **Fixed: a missing gpg on the backup host is now an explicit failure.** Encrypted backup and restore scripts check for
  gpg first and fail with `TUGRA_GPG_MISSING` (exit 5), which becomes the backup's error message and the failure
  notification, instead of an opaque pipe error.
- **Added: cron schedules and age/size retention.** Volume backups and the hub backup accept a 5-field cron (at most
  hourly), `retentionDays` and `maxSizeGb`; database logical backups accept `maxSizeGb`. Prune removes whatever exceeds
  the keep-N count, the age, or the total size (oldest first, sizes in GiB), always keeps the newest backup of each
  volume, and logs when only protected backups remain over budget. Base backups and WAL stay under the existing
  WAL-aware cleanup, and objects whose remote delete failed are not counted.
- **Added: per-volume backup policies.** `PUT` and `DELETE /apps/{id}/volume-backups/policies/{volumeName}` give one
  volume its own cron or interval, switch it off, or override retention. The app-wide job skips such volumes, the
  missing-backup watchdog alerts per policy volume, and cloning an app copies its policies (inert until volume backups
  are enabled on the clone). `GET /apps/{id}/volume-backups/config` returns the schedule, policies, next run and storage
  usage per size pool.
- **Added: schedule preview and encryption-key export.** `GET /backup-schedules/preview?cron=` shows the next runs (in
  the hub's timezone) and the shortest gap. The instance owner can download every encrypted destination's key in a
  sealed file (`POST /instance/backup/destination-keys/export`, opens with `openssl enc -d -aes-256-cbc -pbkdf2 -iter
  600000 -md sha256`), and `scripts/hub-migrate.sh pack` now includes `destination-keys.json` (mode 600) when hub-api is
  running. The destination test also round-trips a canary through gpg with the stored key.

- **Move an app to another server.** An app can be relocated, with its data, to another server of the same team
  (app Settings, General, **Move to server**). It keeps its identity: the same app ID, settings, secrets, webhooks,
  scheduled tasks and history. The dialog runs a read-only preflight on both servers (disk space, tools, ports,
  aliases, volumes, GPU and CPU fit, DNS and domain consequences, an optional real link-speed test), asks you to
  acknowledge each consequence, and starts the move after you type the app name. The app is stopped on the old server
  (checked, not assumed), each volume is packed, sent through the hub in bounded parts (verified by size and SHA-256 at
  both ends, retried per part) and unpacked on the new server with ownership preserved, the app is switched to the new
  server in one database transaction, deployed there, and the old container is removed. The old server keeps a stopped
  copy of the data for the archive period you choose (default 7 days; **Remove old copy now** and an hourly sweeper
  purge it, guarded when the app lives there again). Any failure before the switch leaves the app untouched on the old
  server and restarts it; a failed deploy on the new server restores the app (server, generated domain, host port,
  log drains) from a snapshot and restarts the old copy. A hub restart at any point ends with the app on exactly one
  server (rolled back before the switch, completed or rolled back after it). The move shows live progress and a cancel
  button on the app page until the switch; completion, rollback and failure fire the `app_move_completed`,
  `app_move_rolled_back` and `app_move_failed` notifications. New endpoints `POST /apps/{id}/move/preflight`,
  `POST /apps/{id}/move`, `GET /apps/{id}/moves`, `GET /apps/{id}/moves/{moveId}`, `POST /apps/{id}/moves/{moveId}/cancel`
  and `POST /apps/{id}/moves/{moveId}/purge-source`; `AppView.move` is additive. Swarm/cluster apps, apps with previews or
  linked managed databases, and apps with an active rollout or deploy are refused.
- **Agent: `hub_origin_env_v1`.** The agent exports `TUGRA_HUB_ORIGIN` (derived from its own configured hub URL, never
  from the hub's message) to `backup`-capability commands only, so a hub-built script can reach a signed relay path.
  Update agents before moving an app; an agent that cannot update itself cleanly has to be moved by hand once
  (the preflight reports `agent_too_old`). New hub settings `MOVE_PART_MIB` (default 256, clamped 32 to 1024) and
  `MOVE_MAX_CONCURRENT_RELAYS` (default 2); lower `MOVE_PART_MIB` when a proxy in front of the hub caps request bodies.
  Route `/api/v1/agent-vx/` straight to the hub, like `/api/v1/agent-fs/`.
- **Changed (behaviour, only while or after a move).** While an app is being moved these return 409
  `app_move_in_progress`: config edits, start, stop, restart, delete, rollback, restoring a volume backup, importing a
  volume, creating or deleting a database link, and file-manager writes and moves of volume files. Manual volume
  backups of the app are refused the same way and scheduled ones skip that tick. A pull-request preview webhook is
  skipped and audited as `preview.skipped` (reason `app-move-in-progress`). Deploys keep queueing but wait until the
  move ends (a deploy that is already running when the move starts is waited out for up to 10 minutes, then the move
  rolls back with the app untouched). `Idempotency-Key` values starting with `move:` are reserved and return 400 for
  every client, like `rollout:`; the move's own deploys use them and are exempt from the per-app queue cap.
  Deployments gain a nullable `runServerId` and the `move` trigger (additive). After a move, a rollback target that only
  exists as a local image tag on the previous server returns 409 `rollback_predates_move` (registry and digest-pinned
  deployments are unaffected); restoring a LOCAL volume backup made on a previous server returns 409
  `backup_on_other_server`; deleting a server is refused (409 `server_in_active_move`) while it is part of a move or
  still holds a move's archived data. Deleting an app best-effort removes the old server's archive too, unless you chose
  to keep its volumes: then the archive stays and the hourly sweeper removes it after the archive period. A move is also
  refused while a migration import is still filling the app (`migration_import_active`). When a move fails and the app
  cannot be restarted on the old server it stays flagged as needing attention (with a critical notification) until you
  clear it with **Remove old copy now**, which never removes data that is live on the new server. If an unpacking step
  could not be undone cleanly, the replaced data is kept on the new server as a recovery volume (shown on the move card)
  until you remove it with that same button. Nothing is on by default: the migration adds one table and two nullable
  columns, existing rows are untouched.
- **Known limits of app moves.** Downtime equals the copy time (a cold move; no incremental sync). Extended attributes,
  ACLs and sparse files are not preserved. The copy is unpacked by the BusyBox `tar` of the pinned helper image
  (`alpine:3.21`): every regular file's content, mode, owner and modification time, directory modes and owners, hard
  links and symlink targets are restored exactly, but the owner of a symlink itself (it comes out `root:root`) and the
  modification times of non-empty directories and of symlinks are not (they read as the unpack time). Exactly the same
  limit applies to volume backup restores and volume imports, which use the same helper; a database does not care,
  an mtime-based cache in front of a web root may. Follow-up: a helper with GNU tar would lift it. Host bind-mount data and compose `external:` / `name:` volumes are not
  transferred (each needs an acknowledgement). Metrics and traffic history split at the move. The move deploy uses the
  configured tag or commit, so a mutable `latest` or a branch may resolve to something newer. Managed databases,
  swarm apps, previews and the CLI/MCP surface are out of scope for now. A fronting proxy that caps request bodies below
  `MOVE_PART_MIB` makes the transfer fail cleanly (the app is restored); the link test only detects limits up to 16 MiB.
  A compose app whose YAML publishes fixed ports cannot have them checked for conflicts on the new server (only
  template-installed ports are), so a clash surfaces as a failed deploy and a rollback.

## [0.1.0-beta.14] - 2026-11-15

- **Container labels.** The app's Configuration tab has a **Container labels** card. It lists, read-only, every label
  Tugra applies (Traefik routing, the proxy-network pin, the stable alias, compose config fingerprints; basic-auth
  hashes and the forward-auth address are hidden), built by the same code that writes the deploy scripts, and lets
  you add your own container labels on classic docker-run and swarm apps, with a paste helper for `KEY=VALUE`
  lines and a **Reset to defaults** button. Changes apply on the next deploy. On a swarm they are container labels
  set through a rolling update, and removing or resetting them strips the old ones on the next deploy. Compose apps
  declare their own labels in the compose file, and previews do not take custom labels (previews do not inherit
  them from their parent). Keys in the `traefik.`, `tugra.`, `com.docker.compose.`, `com.docker.swarm.` and
  `com.docker.stack.` namespaces are reserved, and a key set both here and as `--label` in Custom Docker options is
  refused. Cloning an app copies its custom labels. The deployment diff shows `customLabel.<key>` changes without
  the values. New endpoints `PUT /apps/{id}/custom-labels` and `GET /apps/{id}/labels`, and `tugra apps labels
  ls|set|rm|reset`.
- **Changed (behaviour): Custom Docker options reject more label namespaces.** `--label` keys in `tugra.*` and
  `com.docker.compose.*`, `com.docker.swarm.*` and `com.docker.stack.*` are refused in addition to `traefik.*` (a
  `tugra.role` label could make Tugra's own cleanup remove the app's container, and a `com.docker.compose.project`
  label could spoof compose lookups). An app that already stores such a label fails its next deploy or rollback with
  a message naming the label; the running container is not touched.
- **Changed (behaviour): compose files may not set Tugra's labels or join its networks.** A compose file (pasted,
  from a template override, or cloned from git) with `traefik.*`, `tugra.*` or `com.docker.compose|swarm|stack.*`
  labels on a service (or in `deploy.labels`), or an external network named `tugra-*` / `tugra_*` (for example
  `tugra-proxy`), is rejected when it is saved and on the next git deploy. Such a label could declare a route for
  another team's hostname, and the network lets a service answer for every tenant's routes.
- **Changed:** the config snapshot records a fingerprint of each custom label value.
- **Changed (behaviour): a pasted compose file may not build reserved names through variables.** `${VAR}` / `$VAR` in
  a label key (`"${P:-traefik.}http.routers.x.rule=..."`), in `container_name`, or in a top-level network `name` is
  rejected when the compose is saved, because compose substitutes it only at deploy time and the reserved-namespace
  checks would never see the result; label values keep working with variables. `label_file`, and a service
  `env_file` that points at a sensitive host path, outside the compose directory or through a variable, are rejected
  too, and the compose preview returns a fixed error message instead of the raw `docker compose` output.
- **Compose deploy hooks:** the pre-deploy one-off container is started with `traefik.enable=false`, so it can no
  longer register as a Traefik backend of the live router during a deploy. The post-deploy hook (`exec` in the
  running container) is unchanged.
- **Custom label values** are hidden from API tokens without `read:secrets` (`customLabels` on the app view, and
  `GET /apps/{id}/labels` now needs that scope).
- **Log drains: fixes.** Drain pushes to one server are serialized, so an older drain set can no longer reach the
  agent with a newer revision. The agent bounds the total size of a fluentd acknowledgement or handshake reply, retries
  a connection that drops during the fluentd handshake (instead of reporting a configuration error), reports a sink
  that requires user authentication as such, stops an in-flight HTTP delivery when the drain is removed or `logs` is
  revoked, and counts GELF messages it cannot send as dropped and syslog lines cut to the size limit as truncated.
  Changing a drain's type in the edit form clears its stored token. Old custom-named image tags stay reclaimable
  after the image name is cleared.

- **Custom pushed image name and an alias tag.** On an Image or Git app that pushes to a team registry, **Build &
  registry** now takes an **Image name** (a repository path under the registry namespace, for example `team/web`;
  empty keeps `tugra_<app id>`) and an optional **Alias tag** template (`latest`, `{branch}`, `{branch}-{sha}`;
  `{sha}` is the first 12 characters of the built commit and, like `{branch}`, is for Git apps only). The immutable
  `:<deployment id>` tag is always pushed and is still what the deployment records and what a rollback pulls; the
  alias is an extra, registry-side tag that moves on every build (last built, not last deployed), and a rollback
  does not move it. A registry that enforces immutable tags rejects the alias and the deploy fails before the swap
  with the old version still serving; clear the alias tag for such a registry. An alias can never take a
  deployment-id shape, and a name can never start with `tugra_` (reserved for default repositories). A repository can
  belong to one app per registry (a clash returns 409), and clearing the registry or push clears the name and alias.
  `PUT /apps/{id}/build-config` takes `pushImageName` and `pushImageTag` (undefined keeps, null clears); both are
  returned on the app view and recorded in the deployment's config snapshot. Cloning an app no longer shares them:
  the clone pushes to its own default repository, because a copied name would be rejected by the unique index and a
  copied alias would let two apps race on one tag.

- **Fixed: cleanup of pushed local image tags is anchored on the app's own deployment ids.** Removing the local copy
  of a pushed image (a failed or cancelled deploy, adoption, keep-N pruning) used to match only the
  `tugra_<app id>:` namespace; with a custom repository name it now also accepts a tag whose version is one of the
  app's own deployment ids, and never any other image. Apps without a custom name run the same cleanup as before.

- **Pre/post-deploy commands for Compose apps.** The **Pre/post-deploy commands** card now appears on single-server
  Compose apps with a service picker (a dropdown for a pasted compose file; a text field plus **Detect services**
  for a git-sourced one). The pre-deploy command runs in a one-off container of that service after its image is
  pulled or built and before the stack is brought up; a failure fails the deploy with the current stack still
  serving. It does not use `--no-deps`: the service's dependencies are started first so a migration can reach its
  database, including on the first deploy, and if the command fails those dependencies keep running (the service
  itself is never recreated). The post-deploy command runs with `compose exec` once the service is running (and
  healthy, when it has a health check) and is best-effort: a failure is logged and never fails the deploy. Both are
  part of the one durable deploy command, so a hub restart recovers them with the deploy, and a rollback runs
  neither. The service must exist in the compose file: a pasted file is checked when the hooks are saved and when the
  file is edited (a file that drops the hooked service is refused); a git-sourced file is checked against the
  rendered stack at deploy time. `PUT /apps/{id}/deploy-hooks` takes `composeHookService`. Apps without hooks deploy
  exactly as before.

- **Resolved compose preview.** Compose apps (pasted or from git) get a **Preview resolved compose** button that
  shows the file as Compose resolves it (anchors, `extends`, normalisation) via `POST /apps/{id}/compose-preview`
  (scope `read:secrets`, apps:config). The agent runs `docker compose config --no-interpolate`, so `${VAR}`
  references are shown unresolved and no environment value is sent to the agent; literal `environment` and
  build-argument values are replaced with `<redacted>` on the hub, as is any of the app's environment values found
  elsewhere in the file. The preview never touches the running stack's files (a git preview clones into a private
  temporary directory that is removed afterwards), is not cached, and is not exposed through MCP. It needs a Docker
  Compose that supports `--no-interpolate` on the agent (422 otherwise), and the Tugra routing override added at
  deploy is not shown.

- **Inline Dockerfile for Dockerfile builds.** A Git app built with a Dockerfile can store the Dockerfile text on
  the app (**Dockerfile source: Inline**, up to 48 KiB, must start with `FROM` after any `ARG`s) instead of using
  the repository's file. It is passed with `docker build -f` from a path outside the clone, so the repository is
  still the build context (`COPY` paths resolve against it and its `.dockerignore` applies). It is not a repository-free
  app; the Dockerfile path stays stored and is used again when the inline text is cleared. The text is visible only to
  members who can edit the app, is never part of the config snapshot or MCP results (only its size and a
  fingerprint), and is copied by clone and by PR previews. `PUT /apps/{id}/build` takes `inlineDockerfile`.

- **File manager: upload, edit, rename, permissions and delete on app volumes.** A new opt-in server capability,
  `files_write`, adds write access next to the existing read-only `files` (it requires `files`; the web capabilities
  card unchecks it when you uncheck `files`). With it, an app's **Files** tab can upload files (multi-select or drag
  and drop, two at a time, with progress, cancel and retry; a file that already exists asks Overwrite or Skip),
  create folders and files, edit text files up to 1 MiB in place (a concurrent change shows Reload or Overwrite
  anyway), download, rename, change permissions (an rwx grid kept in sync with the octal value; setuid, setgid and
  sticky bits cannot be set) and delete (a folder is a recursive delete and asks you to type its name). Writes run in
  a short-lived, network-less helper container with only that one volume mounted read-write and only the CHOWN,
  DAC_OVERRIDE and FOWNER capabilities; new files get the owner of the folder they land in, so the app user can read
  them, and an overwrite keeps the file's owner and mode. An upload is hashed by the hub, pulled by the agent over a
  single-use signed URL, written to a temporary file in the same folder and renamed into place, so an interrupted or
  tampered upload leaves nothing behind. Symbolic links are never followed or written through. Every change is
  audited with its path and shape, never its content: a change that was dispatched and then failed leaves an
  `app.file.failed` row, and a request refused before dispatch (policy, capability, path, rate limit) leaves an
  `app.file.denied` row with its path and reason code (a busy server leaves none). Changes are paused while a deploy is queued or running, and writing into a running
  database or broker volume (detected from its image or template) needs an explicit acknowledgement. API: `GET /apps/{id}/files/meta`,
  `GET /apps/{id}/files/stat`, `GET|PUT /apps/{id}/files/content`, `POST /apps/{id}/files/mkdir|rename|chmod` and
  `DELETE /apps/{id}/files`; a token needs `write` and `read:secrets` for writes and `admin` for delete. Needs an
  agent that advertises `fs2_v1` (update the agent first; older agents answer `agent_too_old`). `fs2_v1` is a new
  signed, expiring, replay-protected agent message; the legacy list request is unchanged.

- **`files` now also covers file content.** The existing `files` capability used to allow only directory listings.
  It now also allows stat and downloading a file's content (`read:secrets` for tokens), still through the read-only
  helper. Grant it only where you are comfortable with writers of the team reading that application data.

- **`files` can be granted from the web.** The server capabilities card now lists **Files** and **File changes**;
  `files` was previously settable only through the API.

- **Container filesystem browser and editor.** For users with the `terminal` team permission on a server that has
  the `files`, `files_write` and `terminal` capabilities, an app's Files tab gains a **Container (ephemeral)**
  source: browse, download, replace and upload files in the running container (for example `/app` and `/etc`), with
  an editable path field and quick links. It works through `docker cp`, so it also works on stopped and distroless
  containers. Reads, writes and new folders are performed by the Docker daemon as container-root, so they ignore the
  image's `USER` and file modes and can reach files the container's own user could not; rename, permissions and delete
  run `mv`, `chmod` and `rm` inside the container as the image's default user and report `no_binary` when the image
  does not ship them. Changes are lost when the container is recreated, writes are not
  atomic, and a very large directory lists only its first part. Clustered apps are not supported. Every change needs
  the `admin` token scope. API: `GET /apps/{id}/container-files[/stat|/content]`, `PUT /apps/{id}/container-files/content`,
  `POST /apps/{id}/container-files/mkdir|rename|chmod`, `DELETE /apps/{id}/container-files`.

- **Large uploads through the web origin.** The web server's generic `/api/v1` rewrite buffered request bodies in
  memory and cut them at 10 MiB, so a larger upload hung. File uploads and the agent transfer URLs now stream
  through dedicated routes with real backpressure, and the generic proxy is a fallback rewrite. An upload that trickles in below a minimum
  throughput is cancelled, each user may have two uploads in flight per server, a busy server no longer burns the rate
  limit or audit log, a deploy that starts while a body is being received pauses the write, and the web hop to the hub
  idles out after 11 minutes (`HUB_PROXY_TIMEOUT_MS`) instead of fetch's 5.

- **Agent toolchain.** The agent now builds with Go 1.25 (the file helper needs `os.Root` operations that arrived in
  that release). Overwriting a file replaces its inode, so hard links, extended attributes and ACLs of the old file
  are not carried over.

- **GPU detection.** A server's page has a **Detected GPUs** card: GPUs found on the PCI bus, the NVIDIA driver
  and the Docker `nvidia` runtime, and one verdict (ready, driver missing, runtime missing, non-NVIDIA, none, probe
  failed). The result is stored per server, so read-only members see the last snapshot; a member with the
  `servers:ops` permission refreshes an unknown or stale one automatically and can re-run detection with a button
  (`GET /servers/{id}/gpus`, `POST /servers/{id}/gpus/refresh`, capability `bulk`). The probe is a fixed script
  that starts an unprivileged `nvidia-smi` helper container from the agent image (no network, read-only, `--pull
  never`) under its own timeout. BMC and hypervisor display adapters (ASPEED, Matrox, VMware, virtio, QEMU, Hyper-V
  and similar) are listed as virtual displays, not as GPUs. On an app's **Resources** card the GPUs field now shows
  what was detected on its server, one-click values (`all`, a count, `device=<index or UUID>`) and a soft warning
  when the value does not match; it never blocks saving. Cloning an app that requests GPUs to a server with no
  detected NVIDIA GPU keeps the setting and warns. Servers that were never checked read "Not checked yet", never
  "no GPU".

- **Pull request previews from GitLab, Gitea, Forgejo and Bitbucket.** The per-app webhook now recognises
  merge/pull-request events from GitLab, Gitea, Forgejo and Bitbucket (Cloud and Server) as well as GitHub, by
  their own event headers, and creates, updates and removes the preview like the GitHub path. Responses carry a
  `reason` (shown in the provider's delivery log) when nothing happens. Behaviour changes: pull requests from a
  fork (or with an unknown head repository) are now ignored on every provider, including GitHub, because the
  preview builds a branch of the parent repository with the parent's environment and credentials; previews are
  created only for Git-built apps (a close event still removes an existing preview); for non-GitHub providers the
  event's repository must match the app's repository; a Bitbucket "updated" event rebuilds only when the head
  commit changed. Push webhooks are unchanged.

- **Image update check for Image apps.** An app deployed from a registry image now shows whether its tag has a newer
  image upstream: an **Image updates** card on the overview (Up to date, A newer image is available, Pinned,
  Redeploy once to record the digest, and so on), an **Update available** badge, and a **Pull & redeploy** button for
  members who can deploy. The server the app runs on asks the registry for the tag's manifest digest (the hub never
  contacts a registry) and compares it with the digest recorded at the last successful deploy; credentials stored
  on the app are used. Apps are checked every `IMAGE_UPDATE_CHECK_INTERVAL_MIN` minutes (default 360, `0` turns the
  feature off for the whole hub) and again after each deploy; repeated failures back off to once a day.
  `POST /apps/{id}/image-update-check` checks now (deploy permission, throttled to one probe per 30 seconds) and
  `PUT /apps/{id}/image-update-check` turns it off or on for one app. A new notification event,
  `image_update_available`, fires once per new upstream digest; the first check after an upgrade only records the
  baseline, so upgrading produces no notifications. Digest-pinned references are never checked, and editing the tag
  shows no verdict until the next deploy. The app view also gains `canDeploy` and the server view `canOps`, so the
  UI can hide actions the API would refuse.

- **Per-variable environment flags.** Each variable of an Image, Git or Compose app can now be marked
  **Build time** (Git apps: passed to the image build as `--build-arg` / builder `--env`; with **Available at runtime**
  off it is build-only and never reaches the running container), **Literal** (Compose: the value is not expanded,
  `$VAR` and `${VAR}` stay as written; other app types already pass values literally) and **Multiline** (PEM keys,
  JSON). `PUT /apps/{id}/env` takes an optional `flags` object (omitted keeps the stored flags, present replaces
  them; the body is now strict, so unknown fields return 400), `POST /apps` takes `envFlags`, and
  `GET /apps/{id}/env-flags` returns the stored flags. Multiline (and, on Compose, Literal) values are delivered by
  name through the Docker CLI's own environment (`env KEY=... docker ...`): they are never written to the env file
  and never a docker argument (the base64 payload is part of the deploy script, which travels as one `bash -c`
  argument, like the other tokens in it). On Swarm they are decoded inside the container, which needs a shell and
  `base64` in the image; the deploy fails with a clear error otherwise rather than falling back to plain env. The
  name of a multiline or Compose-literal variable must be a plain identifier and must not be one that changes how
  Docker runs: `PATH`, `HOME`, `TMPDIR`, `LD_*`, `DYLD_*`, `DOCKER_*`, `COMPOSE_*`, `BUILDKIT_*`, `BUILDX_*`,
  `XDG_*`, `*_PROXY`, `SSL_CERT_FILE`/`SSL_CERT_DIR`, shell-special names such as `UID`, `RANDOM` or `BASH*`, and a
  short list of ssh and git names that make a process run a program (`SSH_AUTH_SOCK`, `GIT_SSH_COMMAND`,
  `GIT_ASKPASS`, `GIT_CONFIG_*` and similar); names such as `SSH_PRIVATE_KEY`, `GIT_DEPLOY_KEY`, `SSL_KEY` and
  `SSL_CERT` are accepted. Compose lifecycle commands (stop, start, restart, logs, remove and the final `ps` of a
  deploy) carry the same variables, and when every variable is moved out of the env file the previous plaintext file
  is removed. A deploy script that would exceed the one-argument size limit now fails up front with a clear error
  for multiline, build-time and Swarm deploys. Apps with no flags deploy exactly as before. Variables from a Vault
  secret reference cannot be build-time or build-only. The Coolify importer carries Coolify's four flags, imported
  and adopted values with line breaks are marked Multiline, and Dokploy build arguments map to Build time.

- **A line break in an environment value no longer corrupts the env file.** A value with a line break that is not
  marked Multiline - data stored before this release, or reachable through shared variables, the importer, MCP or
  the migrator - used to add extra variables to the env file. Saving such a value without the flag is refused (400).
  Values already stored that way keep deploying: at deploy and rollback time they are delivered as Multiline
  automatically (the deploy log lists `auto multiline: KEY`, nothing is rewritten); only a value whose name cannot be
  a multiline variable, that contains a NUL, or that exceeds 16 KiB fails the deploy, with an error naming the
  variable. The same fail-closed check now covers every env-file writer, so an empty, `=`, CR, LF or NUL in a key,
  or a line break in a DNS-challenge credential or a service variable, is refused with the credential named.
  DNS-challenge credentials are validated when saved (a single line per value, trailing whitespace trimmed) and
  already-stored ones with a trailing newline are trimmed when the proxy is rendered, so they keep working. Shared
  variables reject line breaks when saved.

- **Per-app log drains, container filter and syslog / GELF / fluentd targets.** An app's **Logs** tab has a **Log
  drains** card: a drain scoped to one app ships only that app's containers (its container, its rolling-deploy
  twin, compose services, swarm tasks on every member server), never other apps or databases. Compose apps that
  are not deployed to a swarm can narrow a drain to named services; a server-wide drain can narrow itself with
  container name patterns. New targets next to HTTP, Loki and Datadog: syslog (RFC 5424 over UDP, TCP or TLS),
  GELF 1.1 (UDP with gzip/zlib and chunking, TCP, TLS) and fluentd Forward (TCP or TLS, acknowledgements, optional
  shared-key handshake), all written without third-party libraries, with per-sink queues so a dead sink never
  stalls the others. Each drain shows a delivery state (delivering, waiting, agent offline, agent update required,
  failing with a failure class, and so on) from the agent's own reports, and a server's **Log drains** tab lists the
  app drains shipping from it (name, type, app, delivery; never the endpoint). Egress is restricted: cloud metadata
  and link-local addresses are blocked for per-app drains and for server-wide syslog, GELF and fluentd drains
  (server-wide http, loki and datadog drains keep their previous unguarded reach), and per-app drains cannot reach loopback, private or CGNAT ranges
  unless **Allow private network targets** is set, which needs `servers:ops` on the app's server team in addition to
  `apps:config`. Drains travel to the agent in a signed `log_drains_v2` frame gated on the `logs` capability; an agent
  without it receives only plain server-wide http/loki/datadog drains (exactly as before) and shows **Agent update
  required** for the rest. Upgrade the hub first. See [Log drains](docs/log-drains.md) for the guarantees: delivery
  is best-effort and at-least-once, lines emitted while the agent is disconnected are lost, UDP cannot confirm
  delivery, boundary lines can repeat after a tail restart, a container using a log driver `docker logs` cannot
  read is not forwarded, and previews, clones, importers and config snapshots never include drains. Behaviour
  changes: server drain `PUT`/`DELETE` now return 404 when the URL's server id does not own the drain (it was
  ignored); http, loki and datadog endpoints written through create/update must be `http(s)` URLs (stored rows are
  not re-validated); on agents with `log_drains_v2`, revoking the `logs` capability now actually stops drain egress
  (`logs` is granted by default, so default setups are unaffected); the agent keys log tails by container id, reads
  stdout and stderr as separate streams and may reorder lines slightly inside a batch; the drain views gain
  additive keys (`scope`, `appId`, `containers`, `options`, `allowPrivate`, `delivery`, `status`).

- **Log drains: fixes.** A container that restarts quickly is tailed again (the old tail was never removed), a
  line longer than 1 MiB no longer stops its tail, and deleting an app re-pushes the drains of the servers it was
  shipping from.

## [0.1.0-beta.13] - 2026-11-15

- **No container-log stream before the first deploy.** The Logs tab of a never-deployed app no longer opens a
  `docker logs --follow` on a container that does not exist yet (it used to print "No such container" on every
  reconnect). The card says that container logs appear after the first deploy; `GET /apps/{id}/logs/stream` and
  `/logs/download` answer 409 for an app in the NEW state.

- **Cleanup options when deleting an app.** The delete dialog can also remove the app's custom Docker networks
  and prune dangling build cache. Networks are removed only if Tugra created them (they now carry a
  `tugra.managed=true` label), no other app on the server lists them and nothing is still attached; `tugra-proxy`,
  `tugra-net`, `tugra-apps` and networks you made by hand are never touched. Networks created before this release
  have no label (Docker cannot add one to an existing network) and are left in place. The build cache is
  host-wide, so it is pruned on the build server (or the app's server) and may make another app's next build
  slower. The API takes `pruneNetworks=1` and `pruneBuildCache=1` on `DELETE /apps/{id}`, and all four delete
  query parameters are now documented as optional.

- **More resource limits for Image and Git apps.** Memory plus swap, a maximum process count, shared-memory
  size, CPU weight and CPU pinning, next to the existing memory and CPU limits. They are `docker run` flags, so
  Compose and Swarm apps refuse to set them (clearing is always allowed); the Resources card shows them for
  single-server apps. Unset, the run line is unchanged. A flag you also set in Docker options takes precedence.
  A rollback re-renders from the current settings, so it applies today's limits, not the ones from the deploy
  being restored.

- **Honest app status.** The app header, list and Overview now read from the container-health poll: Running,
  Running (unhealthy), Running (no healthcheck) or Starting, instead of the lifecycle status alone. A
  crash-looping container shows as unhealthy; missing or stale data never raises an alarm. HTTP and auto health
  checks still gate deploys only, so an app that relies on one reads plain Running. The app API gains
  `containerHealth`.

- **Per-app container operations and networking.** Set a graceful stop window (`--stop-timeout`, also used by
  deploy swaps, Stop and Restart), a drain pause for zero-downtime deploys (both versions keep serving for N
  seconds before the old one stops), a cap on `on-failure` restart retries, a stable container name that
  resolves on every network the app joins, and extra Docker networks per app. The app page shows the internal
  address other containers can reach it on. Unset, nothing about a deploy changes.
- **Behaviour change: apps without a domain now join the shared `tugra-apps` network.** A classic Image/Git app
  with no domain, no managed-database link and no `--network` in its Docker options is created on a per-server
  `tugra-apps` bridge on its next deploy instead of Docker's default bridge, so apps on the server can reach
  each other by container name. Anything that relied on default-bridge addressing (the `docker0` gateway, a
  fixed bridge IP) must be adjusted; add `--network` in the app's Docker options to keep full control.

- **Git and build settings per app.** Git submodules, Git LFS, shallow clone, disabling the build cache, passing
  env vars as build arguments, and a source commit mode (`SOURCE_COMMIT` off / runtime / build and runtime). Two
  behaviour changes for existing Git apps on their next deploy: the container now gets a runtime `SOURCE_COMMIT`
  env (a `SOURCE_COMMIT` you set yourself wins; Build settings, Source commit, Off opts out), and the clone
  exports `GIT_LFS_SKIP_SMUDGE=1` unless Git LFS is enabled, so LFS files stay pointer stubs (the build log
  warns when `.gitattributes` uses LFS). Submodules and LFS authenticate with the app's token for any repository
  on the same git host; previews never clone submodules or pull LFS. The agent image now ships `git-lfs`.

- **Breadcrumb shows the environment.** App and database pages now read Projects, project, environment, then the
  resource, and the environment crumb jumps straight to that environment's card on the project page.
- **Clone an app into another environment.** The clone dialog now has an Environment picker (this team's
  environments, defaulting to the app's own) and shows what was not carried over once the clone is created. The
  hub also checks the caller's access to the destination project when moving or cloning an app to another
  environment.
- **Link a Git provider from the app's Source card.** Pick a connected provider (GitHub App, Gitea, Forgejo,
  Codeberg) for a Git or Git-compose app, or unlink it, without leaving the app. Only this team's providers for
  the repository's host are offered, and a linked provider takes precedence over a stored personal access token.
  `GET /git-sources` now also returns each source's `cloneHost`.
- **"Links" menu in the app header.** Apps with more than one address (alias domains, per-service domains on a
  compose app, published compose ports) get a "Links (n)" menu that opens each one in a new tab, visible to every
  viewer; the Overview's Live URL row lists them all. Apps and `GET /apps` responses gain a `links` array (primary
  first); per-service domains are included on `GET /apps` and `GET /apps/:id` only.
- **Analytics tab on every app.** The same visitor analytics as the Traffic page (requests, status classes,
  bandwidth, latency, unique visitors, countries, paths, browsers), scoped to the app's own primary, alias and
  per-service domains, with a domain picker and clear empty states (no domain, analytics off on the server, no data
  yet). `GET /traffic/*` gains an `appId` filter that needs access to that app and can only narrow, never widen,
  what a caller sees. A clustered app shows traffic recorded on its own server only.

## [0.1.0-beta.12] - 2026-11-14

- **Per-deployment detail page.** Every deployment row opens its own page: a queued → started → finished
  timeline with queue wait and run time, who or what triggered it, the deployed commit (linked to the
  repository), image tag and digest, the configuration diff against the previous deployment, the full build
  log (following live while the deploy runs), and cancel / roll back / analyze actions — with honest notes
  when a deploy was interrupted, recovered, auto-rolled-back or cancelled. The deployments list no longer
  carries every build log, so the app page polls far less data.
- **PostgreSQL point-in-time recovery.** Enable PITR per database: WAL archiving is turned on with a verified
  restart, segments are shipped to the database's backup destination, physical base backups run on demand or
  on a schedule, and the panel shows the recoverable window with a picker to restore to any second into a new
  database. Retention is WAL-aware so a restorable base is never left without its WAL.
- **Restore-verify drills.** Prove a backup restores: on demand or on a schedule, the latest backup is
  restored into a disposable database and the result is recorded on the source; a watchdog alerts when the
  drill stops running or starts failing.
- **Fleet rollouts.** Deploy a release across many apps as canary → waves with a per-app health gate, a bake
  window, fail-fast halt, resume, and a one-click fleet rollback to each app's previous version, with
  notifications for halted / completed / rolled-back rollouts.
- **Post-cutover auto-rollback (opt-in per app).** Rolling deploys can keep the previous container through a
  soak window after traffic switches and revert automatically if the new version fails its health checks early.
- **Build secrets.** Dockerfile builds can mount secrets via BuildKit `--secret` so tokens never land in the
  image or its history (unlike build args).
- **Secrets key rotation.** Rotate `SECRETS_ENCRYPTION_KEY` without re-entering any secret or touching your
  apps (the hub restarts twice): keep the old key as a previous key, re-encrypt every stored secret from
  Settings → Instance, then drop the old key once the panel says it is safe.
- **Digest-pinned updates.** The signed release manifest now records each image's digest; the self-updater
  pulls hub and web by digest and refuses an image whose version label does not match the release. Older
  manifests keep updating by tag.
- **Safer installer and updater.** A mandatory pre-update restore point (database dump + `.env` copy) before
  any update; `X-Forwarded-For` is trusted only from private, loopback or explicitly listed proxy peers; an
  existing install turning HTTPS moves its raw ports to loopback (`--keep-raw-ports` opts out); atomic `.env`
  writes; the updater also refreshes the bundled agent; `bootstrap.sh` fetches by branch, tag or commit and
  leaves a checkout that `git pull` can update; abort paths restore the pre-run `.env`.
- **Deploys survive a hub restart.** A deploy that is running when the hub restarts (or when the agent's
  connection drops) is no longer marked failed blind. The agent keeps running it and keeps a local command
  journal; when it reconnects the hub picks the deploy back up and records the real outcome — success,
  failure, auto-rollback or cancelled — with the live log continuing in the panel. Only when the result
  genuinely cannot be known (the agent itself restarted, or it never reports back before the deadline) does
  the deploy show as interrupted, and the app's status is never changed on a guess. Requires the updated
  agent (older agents keep the previous behaviour until they are updated via *Update agent*).

## [0.1.0-beta.11] - 2026-11-12

- **Resumable queued deploys.** Single-server deploys still queued when the hub restarts are no longer dropped;
  they run when the server's agent reconnects. Deploys get a durable idempotency key so a retried request can
  never enqueue twice.
- **Agent reconnect fixes.** A reconnecting agent supersedes its stale socket instead of flipping offline; an
  agent self-update re-attaches its Docker networks so a single-box agent keeps reaching its hub.
- **Proxy churn fix.** Traefik is recreated only when its configuration actually changes, and per-server
  reconciles are coalesced, so a deploy no longer causes a brief edge outage for every app on the server.
- **Supply chain.** Postgres and Redis images are digest-pinned; every release ships Sigstore-signed SLSA
  provenance and an SBOM.
- **Server patching** returns a clean 503 when the agent is offline, self-heals an interrupted `dpkg`, and
  outwaits the host's patch backstop.

## [0.1.0-beta.7] – [0.1.0-beta.10] - 2026-11-11 / 2026-11-12

- **Protocol gate.** The hub refuses agents that are protocol-incompatible or older than an operator-set
  minimum, at enroll and at auth, with a clear reason.
- **Failed-update recovery.** A failed self-update actively restores and verifies the previous version; when
  that is impossible the panel shows a `recovery_required` state with the exact manual steps.
- **Idempotency leases.** Long requests hold their idempotency claim with a heartbeat so a retry never re-runs
  them.
- **Monitors.** A just-created metric monitor stays UP until its first sample; recovery is gated on sample
  freshness.
- **Volume backups** are labelled honestly as file-level copies, and volume restores are validated and
  snapshotted before anything is wiped.
- **MCP** grows to 53 tools (31 read, 22 mutate).
- **UI.** Deploy markers on metric charts, resizable live-log panel with tinted error lines, dismiss-safe
  toasts, a system theme option, accessible menus and confirmation dialogs, an opt-in feedback flow that
  prefills a GitHub issue, and an update badge in the top bar.

## [0.1.0-beta.6] - 2026-11-10

- **Traffic analytics.** A new Traffic page (under Monitor) with privacy-preserving, self-hosted visitor
  analytics, computed on your own server from the reverse proxy's access log — no third-party service and
  nothing leaves your machine. Enable it per server (Maintenance → Traffic analytics). It shows requests
  and bandwidth over time, a status-code breakdown, top paths, p95 latency, unique visitors, a bot/human
  split, and visitor browser, OS, device, referrer, country (with a world map), city and network
  breakdowns. Raw client IPs, User-Agents and Referers are aggregated locally and never sent to the hub;
  unique visitors use a HyperLogLog sketch that stores no IPs; query strings and path tokens are stripped.
  Country/city geolocation works out of the box via a bundled DB-IP Lite database (offline, no download).
- **Load average and swap in server monitoring.** The agent now reports 1/5/15-minute load average and
  swap usage; the server Monitoring tab shows a load-average chart and a swap-usage chart, and the live
  gauges show a swap meter and a load-average readout. Older agents simply omit them.
- **Cross-fleet hottest containers.** The dashboard now ranks the busiest containers across every server
  you can see, by CPU, each linking to its app or database.
- **Container type icons.** Each row in a server's container list carries a small type glyph
  (app, database, system, other) so the list scans by kind at a glance.

## [0.1.0-beta.5] - 2026-11-08

- **Cleaner server metric charts.** Metric charts now render two per row (wider and more readable)
  instead of being packed four or five across; Network in/out and Disk read/write are each combined
  into a single two-series chart with per-series values in the legend; and the dashboard fleet chart no
  longer reflows from full-width to two columns as its data loads.

## [0.1.0-beta.4] - 2026-11-08

- **Update checks now offer the next beta.** A version-comparison bug meant the panel never showed a
  newer beta of the same base version (e.g. 0.1.0-beta.2 → 0.1.0-beta.3) as available, so beta testers
  could not update from the panel. Pre-release versions are now ranked per SemVer §11.4, so the next
  beta is offered like any other update.
- **Polish from live-demo feedback.** The dashboard fleet tiles no longer reflow when metrics load; the
  beta notice banner no longer shows a stale version after an update; and the app header's
  Restart / Redeploy / Stop actions have clearer, distinct icons and grouping.

## [0.1.0-beta.3] - 2026-11-08

- **Panel UX overhaul.** A grouped, collapsible sidebar; consistent hover/focus/active states and
  accessible tabs across the panel; shared list cards with skeleton loaders and localized status
  labels; a sortable, filterable, paginated server table; a resize-aware multi-series chart
  primitive; a fleet-cockpit dashboard; fleet **Wall** and **Heatmap** metric views; and an
  unsaved-changes guard that warns before you navigate away from a config edit in progress.
- **Dokploy import now carries ingress.** Importing from Dokploy brings over domains, TLS / cert
  type, path routing, redirects and HTTP basic-auth (fetched secret-free), not just the app itself.

- **Fixed: an agent could permanently brick its own identity on a transient hub rejection.** On any
  rejected reconnect with an enroll token set, the agent used to erase its stored identity and fall back
  to enrollment — which cannot succeed for an already-enrolled server, so a mid-handshake hub restart or
  a brief DB hiccup left the agent looping on "rejected" forever (control plane down until a manual
  re-enroll). Now the hub distinguishes an unknown identity (server row gone / never enrolled → it asks
  the agent to re-enroll via an explicit `code: "reenroll"`) from a generic/transient rejection, and the
  agent discards its identity **only** on that explicit signal — and even then not until a fresh enroll
  succeeds, so a spurious signal can never destroy a good identity. A persistent bad-signature is now
  logged on the hub. Rollout: the fix takes effect agent-side, so **upgrade the hub first, then push the
  agent update** (an un-upgraded agent keeps the old behaviour until it updates).
- **Automatic HTTPS for the control panel (opt-in).** `install.sh --domain <host> --auto-tls --acme-email
  <you@domain>` now provisions the panel's TLS itself — the bundled Traefik gets a Let's Encrypt certificate
  and path-routes the single origin, with no hand-written reverse-proxy config. Works behind Cloudflare (a
  grey DNS record, SSL mode Full, or a DNS-01 token). Opt-in: plain `--domain` stays bring-your-own-proxy and
  the only outbound call is to Let's Encrypt for your own domain (no phone-home). The hub and web join a
  dedicated `tugra-panel` Docker network that Traefik routes over, isolated from deployed apps. Before
  provisioning, the installer sanity-checks the domain — that its A record points at this server (HTTP-01)
  or that the Cloudflare token is valid (DNS-01) — and prints the exact fix up front instead of letting the
  certificate fail silently. Check or re-apply from **Settings → Panel HTTPS** (`GET`/`POST
  /instance/panel-tls`). See [docs/install.md](docs/install.md).
- **Turnkey add-server:** the agent installer now auto-installs Docker (via get.docker.com) when it's
  missing and the script runs as root — matching the hub installer, so adding a second/remote server is a
  single pasted command. Opt out with `TUGRA_SKIP_DOCKER_INSTALL=1`; a non-root run still prints the manual
  install hint (nothing half-installs).
- One-click Coolify database migration: after importing a Coolify fleet, mint a one-time migration
  token for the import operation and paste the printed one-liner on the Coolify host. It dumps each
  Postgres, MySQL, MariaDB, Redis, KeyDB and Dragonfly database and restores it into the matching
  Tugra database — cross-host, with the token only ever in the environment and no database password
  ever reaching the hub. MongoDB, ClickHouse, LibSQL and app volumes stay on the manual runbook.
  See [docs/coolify-migration.md](docs/coolify-migration.md).
- Coolify import env-remap: a read-only preview, then a confirm-gated apply, rewrites each migrated
  app's environment to point at its new Tugra database (secret-masked diff, a `planHash` the apply must
  match, and a one-call undo). Cross-host/swarm/compose apps are shown as needs-manual, never half-wired.
- Managed-DB network link: an app can opt into the node-local `tugra-net` so a migrated (or native)
  co-located app reaches its database by container name; the env-remap apply wires eligible apps in.
- OS patching now patches the **host**, not the agent's own container. It runs the package manager in
  the host namespaces via a one-shot privileged helper launched from the agent's image, and fails
  closed (a clear error, never a silent container-only patch) if it cannot enter the host.
- **Anonymous usage stats (on by default, opt-out).** The hub now sends a once-a-day anonymous ping:
  aggregate counts (servers, apps, databases, deploys, teams, users, clusters, monitors, containers)
  plus its version, edition and OS/arch, keyed by a random, stable instance id. The payload carries no
  IP, hostname, domain, email, app or server name, and the receiver does not store the sender's IP. See
  the exact payload — and opt out — in **Settings → Anonymous usage stats**, or set `TUGRA_TELEMETRY=0`
  (a hard off that the installer's `--no-telemetry` writes). Every outbound connection Tugra can make is
  inventoried in [docs/security.md](docs/security.md).
  **⚠️ Upgrading from a pre-telemetry release (0.1.x):** earlier versions made no such call. This upgrade
  turns the stats **on** — if you want to stay off, set `TUGRA_TELEMETRY=0` (or flip the Settings toggle)
  after upgrading.
- **No update ping, IP probe or version checks by default.** A fresh install makes no update ping, no
  public-IP probe, no Prisma version check and no Traefik version check (anonymous usage stats above are
  the one deliberate default-on call) — otherwise it contacts only the registries it pulls images from.
  Update checks are opt-in (`install.sh --enable-update-checks`, or `UPDATE_MANIFEST_URL`/`_PUBLISHER_KEY`
  in `.env`); public-IP detection is opt-in (`--detect-public-ip`, or pin one with `--public-ip <ip>`).
  **Existing installs:** your `.env` keeps `UPDATE_MANIFEST_URL`, `UPDATE_PUBLISHER_KEY` and
  `LOCAL_SERVER_PUBLIC_IP` from the previous installer (values are written once). To stop update checks,
  blank those three keys and restart hub-api; leave them to keep update checks on.
- **Operator notice banner.** A signed, top-level `notice` in the update manifest shows the instance owner
  a dismissible banner (info / warning / critical) on every page — an announcement decoupled from releases
  (security advisory, "please upgrade", maintenance). Published or cleared without cutting a release via the
  **Publish notice** workflow (`gh workflow run notice.yml`); the message is plain text and any link is
  https-only. A release carries an active notice forward unchanged.
- **Per-app proxy controls.** Per-app rate limiting, an IP allow-list, HTTP basic-auth, path-prefix routing
  (serve an app under `<domain>/<prefix>`), and custom regex redirects — all through Traefik middlewares,
  configured from the app's domain/options card.
- **More deploy controls.** Tunable health-check timings + expected status; a per-app restart policy; pin a
  Git deploy to a specific commit SHA; watch-paths (deploy only when matching files change); container
  ENTRYPOINT/CMD override; Dockerfile build `--target`; extra published ports (multi-port TCP/UDP) for
  docker-run apps; a per-app auto-deploy switch with Gitea/Forgejo and Bitbucket webhook signatures; exclude
  env vars from PR previews; and a cap on concurrent PR previews (oldest evicted).
- **Operator-authored Traefik dynamic config.** A server admin can create/edit/delete raw Traefik dynamic
  YAML (middlewares, TLS options, services), validated and hot-reloaded into the proxy — server-scoped, so
  it never reopens the per-app label surface.
- **External secret stores (Vault).** Reference secrets from HashiCorp Vault, injected at deploy time, with
  a providers page and a per-app "external secrets" card (Pro).
- **Backups:** cron-expression schedules and age-based retention, alongside the existing copy-count retention.
- **Icons everywhere:** upload a custom icon for projects, teams and databases (parity with app icons), and
  opt in to also remove images when deleting an app (reclaim disk).
- **Servers:** a description and timezone per server (the timezone drives the cleanup cron), and a default
  disk-usage monitor auto-provisioned on enrollment.
- **`tugra-cli` on npm.** The command-line client is published as [`tugra-cli`](https://www.npmjs.com/package/tugra-cli)
  (`npm i -g tugra-cli`) — drive the hub's REST API from the terminal or CI.
- **Fixed:** the installer now persists a pinned `TUGRA_VERSION` to `.env`, so a version-pinned install (e.g.
  a beta) survives restarts instead of drifting back to `:latest`.
- **Security:** per-app `dockerOptions` can no longer set `traefik.*` labels, `--name`, `--env-file` or
  `--label-file` — closing a cross-tenant router-hijack surface. The operator dynamic-config editor above is
  the sanctioned, server-scoped way to author proxy rules.

## [0.1.3] - 2026-10-20

- Database live logs: stream and download a database container's logs from a new Logs
  tab, the same viewer applications already use.
- Fleet-wide OS updates: check and apply OS package updates across many servers at once
  from the servers bulk bar; reboots are never automatic.
- Smoother navigation: clicking anywhere on a server, project or cluster-member row opens
  it, and database and project lists now show the engine's brand icon.
- Clearer wording: database actions now read Deploy / Redeploy (was Provision).
- Releases now publish GitHub release notes from this changelog.

## [0.1.2] - 2026-10-20

- Smoother create to deploy flow: new apps and databases start right away (opt-out
  per resource), with live deploy output, status-aware actions and clearer empty states.
- Panel polish: team badges in the all-teams project list, a reveal toggle for secret
  connection fields, and a clearer message when a shell target is not running yet.

## [0.1.1] - 2026-10-20

- Turnkey quick start: a one-command installer (`scripts/bootstrap.sh`) that installs
  prerequisites, sets up Docker automatically, and shows a startup banner, a requirements
  check and step-by-step progress.
- The bundled single-box agent connects automatically after owner setup; the web UI,
  terminal and webhooks resolve the hub's public address at runtime.
- Agent resilience (re-enrollment, a larger message limit, process-group command timeouts)
  and a safer self-update (post-update health check with automatic rollback).

## [0.1.0] - 2026-10-20

Initial public release. Tugra is a self-hostable control plane for deploying, monitoring, backing up
and orchestrating servers — from a single Raspberry Pi to a fleet.

**2026-10-05**

- **One-click Cloudflare DNS setup** — store a Cloudflare API token as a team DNS credential, then set up a
  custom domain in one step: Tugra creates the apex `A`/`AAAA` records (one per cluster-ingress node for
  failover) plus an optional `www` `CNAME` and wires the app's HTTPS (`POST /apps/:id/domain/auto-setup`,
  with dry-run preview and an explicit `overwrite`). Copy-paste records for any other DNS provider
  (`GET /apps/:id/domain/manual-records`), propagation check (`POST /apps/:id/domain/verify`) and teardown
  (`DELETE /apps/:id/domain/dns`) are included, as is the `tugra apps domain` CLI command and the
  `setup_app_domain` / `verify_app_domain` MCP tools. Cloudflare only in this release; records are created
  DNS-only (never proxied) to avoid the Flexible-SSL redirect loop; a record that points elsewhere is
  replaced only with `overwrite`, and `TXT`/`MX` records are never touched.
- **Personal-access-token API parity** — teams, notification channels, registries, Git sources, cloud
  credentials, the audit log and saved views are now reachable with scope-checked PATs (and the CLI), not
  only a browser session; the same team-permission checks still apply. Token management stays session-only.
  Hardened audit-log redaction and team-permission checks.
- **Per-token API rate limits** — each personal-access-token request is counted against its own budget (default
  300 req / 60s, `API_RATE_LIMIT` / `API_RATE_WINDOW_SEC`) on top of the global per-IP throttle; responses carry
  `X-RateLimit-Limit`/`-Remaining`/`-Reset` and an over-budget call returns `429` with `Retry-After`. Browser
  sessions are unaffected, and a Redis outage fails open. (Pagination and a richer CLI/SDK are still planned.)

### Added

- **Deploy** — from Git (Nixpacks / Dockerfile / static-site), Docker Compose, or a container image;
  preview deployments per pull request; rollbacks, resource limits and health checks.
- **Domains & TLS** — custom domains behind an automatic reverse proxy (Traefik), with Let's Encrypt
  certificates via HTTP-01 and DNS-01 (wildcard) challenges.
- **Databases** — managed databases across 9 engines (PostgreSQL, MySQL, MariaDB, MongoDB, Redis, KeyDB,
  Dragonfly, ClickHouse, LibSQL), with backups to local storage or S3/R2-compatible off-site storage,
  and one-click restore.
- **Monitoring & notifications** — uptime monitors (HTTP/TCP/metric checks) with configurable
  notification channels.
- **Clustering** — Docker Swarm-based multi-server clusters, with fleet-wide bulk operations. The overlay
  network is now **encrypted by default** (VXLAN + IPsec) for inter-node traffic; a background health check
  alerts (`swarm_degraded` notification) when a cluster drops from healthy to degraded; per-app soft resource
  reservations (`--reserve-memory`/`--reserve-cpu`) are supported for swarm scheduling; and stop/start now
  waits for the service to actually converge.
- **MCP server** — a built-in [Model Context Protocol](docs/api.md#mcp-server) server
  (`POST /api/v1/mcp`) with 46 tools for AI assistants and agents: 25 read tools (applications,
  servers, clusters, databases, monitors, fleet rollups, a read-only volume file browser) + guided
  prompts, plus 21 PAT-scoped mutate/ops tools (app lifecycle +
  live scale, env config, swarm operations, one-click domain DNS setup/verify, and a preview-then-confirm
  fleet action). Irreversible tools (dissolve a swarm, remove an app) require echoing the resource name;
  OAuth for third-party clients is still planned.
- **Web dashboard** — the Next.js web UI covering deployment, monitoring, backups, teams/projects and
  instance settings.
- **Public API & CLI** — a versioned REST API (OpenAPI) and the `tugra` CLI.
- **Platform** — signed hub↔agent protocol (dial-out WSS, ed25519-signed commands, capability scoping),
  teams/roles/invites, projects & environments, scheduled tasks, server patching, and signed self-update.
