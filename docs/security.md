# Security

An overview of Tugra's security model, with links to the authoritative details. To **report a
vulnerability**, see the [security policy](../SECURITY.md) — please don't open a public issue.

## Security model

- **Signed agent protocol.** The agent dials out to the hub over WSS (no inbound ports); the hub signs
  every command with an ed25519 key that the agent pins, and rejects anything unsigned. Each server is
  granted a capability set the agent enforces fail-closed. See [architecture](architecture.md).
- **The agent's own catalog of operations.** For a growing part of its work the hub sends no script at all: it signs the name of an
  operation and a few arguments, and the agent builds the script itself after checking each argument. This covers cleanup, OS updates and the
  reboot, the server scan, containers and volumes, container health, package lists and the everyday swarm calls. An operation is used only
  when the agent carries exactly the script this hub would send; an older agent, or one of another version, gets the signed script as before,
  so nothing has to be updated together. Everything else still uses signed scripts: builds, deploys, backups, *Run command*, the terminal, and
  some steps next to the ones above, such as checking the sites around a reboot or reading the log of a container that crashed.
- **Refuse signed scripts on a server (optional).** Write a capability into `/etc/tugra/agent-catalog-only` on the server, one per line, and
  restart the agent (`docker restart tugra-agent`): under it the agent then runs operations of its catalog only and answers any script with a refusal. Today
  `cleanup` can be set; other words are ignored and named in the agent's log. It says something about a server only together with its
  capabilities: a server that also has *Deploy* still runs signed scripts under that one. If the hub and the agent are of different versions,
  a cleanup page can say that the agent must be updated first. To go back, remove the line and restart the agent. The file stays when the
  agent updates itself (`TUGRA_CATALOG_ONLY=cleanup` in the agent's environment does the same, but an update does not carry it over).
- **Agent ↔ hub transport and identity.** The agent pins the hub's signing key at enroll and every hub endpoint (including
  ones the hub later pushes in a signed list) must present that key *and* prove it with a per-connection signature. On a
  bare-IP install the hub serves `wss://` with a persisted self-signed certificate whose fingerprint is in the install
  command; the agent pins that leaf. Plain `ws://` requires an explicit `--hub-insecure` (commands stay signed, but
  environment values and secrets would travel readable) and the UI warns about it. See
  [architecture](architecture.md#hub--agent-protocol). The identity proof is bound to the handshake, not to the address:
  keep only names you control as an agent's install address, and unset `TUGRA_HUB_REPIN` once the new key is accepted.
- **Fail-closed secrets.** `HUB_SIGNING_KEY` is required in production (the hub won't boot without it
  outside dev/test). Stored secrets (env vars, credentials, DB connection strings) are encrypted at rest
  with `SECRETS_ENCRYPTION_KEY`; the key can be rotated without downtime (see
  [Rotating the secrets key](#rotating-the-secrets-key)).
- **API access control.** Personal access tokens are scoped; secret values are gated behind `read:secrets`.
  The instance owner can disable PAT access entirely (`apiEnabled`) or restrict it to an IP allowlist
  (`apiAllowedIps`). Details in the [API docs](api.md).
- **Write-only variables.** An app's or a shared variable can be marked *Write-only*: deploys use the value, and the hub no
  longer returns it to anybody, `read:secrets` and `admin` included. Its name stays visible, and the app's logs show `••••`
  in its place. What it does not cover: a value shorter than four characters is not recognised in a log, whoever may open a
  shell in the container or read its files can still see its environment, a log drain sends lines on as the app
  printed them, and a hub rolled back to a version before this one returns the value again.
- **Who read a secret.** Every answer that carries a secret value (variables, build arguments and secrets, a database's
  credentials, variables and config file) is recorded in the audit log, with who got it and how many values, never the values.
  A token that is refused (scope, project limit, address, API switched off) is recorded too, with what it tried. Repeats
  within an hour are one entry with a count and the last time. *Shared Variables → Age of the values* lists every variable
  with the age of its value and its last read.
- **Source IP trust (`HUB_TRUSTED_PROXY`).** Off by default: the raw TCP peer is the source IP and cannot be
  forged. With `HUB_TRUSTED_PROXY=true` the hub reads the rightmost `X-Forwarded-For` entry **only when the TCP peer
  is a loopback / private (RFC1918, Docker bridge, CGNAT, ULA) address**, so a direct hit from the public internet
  on a raw published port cannot forge its own IP past the PAT allowlist, throttling or the observed server IP. A
  reverse proxy with a **public** egress IP (a proxy on another host) must be listed in `HUB_TRUSTED_PROXY_CIDRS`
  (comma-separated IPs/CIDRs; `0.0.0.0/0,::/0` trusts any peer — only when the proxy alone can reach the port).
  This is defense in depth next to the loopback bind the installer applies. By default private peers stay trusted,
  so a host on the same LAN/VPN that reaches the raw hub or web port could forge its source IP; set
  `HUB_TRUSTED_PROXY_STRICT=true` to trust **only** the `HUB_TRUSTED_PROXY_CIDRS` peers (list your proxy's subnet,
  e.g. from `docker network inspect <panel network>`; the hub refuses to boot in strict mode without
  `HUB_TRUSTED_PROXY=true` and at least one valid CIDR, and a wrong CIDR collapses observed IPs to the proxy
  address). The rightmost `X-Forwarded-For` entry must be a valid IP (a port suffix or IPv6 brackets are parsed);
  a malformed one is treated as no source IP, so it is denied by the API allowlist rather than recorded.
- **Browser IP through the web container.** The chain is browser → reverse proxy (bundled Traefik) → web (Next) →
  hub. Verified against Next 15.5 (the pinned line): Next's `/api/v1` rewrite proxy and the streaming route handlers
  forward the browser's headers **verbatim** and do not append the address of the peer they accepted, so a client
  that reached the web port could previously hand the hub any `X-Forwarded-For` (the hub trusts the web container, a
  private peer) and a client-supplied `CF-Connecting-IP` rode along unchecked. The web server now starts through
  `apps/web/server.mjs`, which runs a guard on the raw request (where the socket is visible) before Next sees it:
  behind a trusted proxy peer it keeps **only** the one `X-Forwarded-For` entry that proxy observed (the leftmost,
  client-supplied entries are dropped); from any other peer it replaces the chain with the socket address and drops
  `CF-Connecting-IP`; a malformed chain becomes `unknown`, which the hub refuses; `X-Real-IP` and `Forwarded` are
  always dropped. The guard applies the hub's own rules from the same variables (`HUB_TRUSTED_PROXY`,
  `HUB_TRUSTED_PROXY_CIDRS`, `HUB_TRUSTED_PROXY_STRICT`, passed to the web container by `docker-compose.yml`), and
  both share one implementation (`packages/shared/src/client-ip.ts`). Bundled Traefik discards any inbound
  `X-Forwarded-For` (it is configured without `forwardedHeaders.trustedIPs`) and sets it to the peer it saw, so the
  hub receives the browser's address. Remaining limit, same as the hub's default mode: a host on a *private* address
  that can reach the raw web or hub port is trusted as a proxy; bind the ports to loopback (installer default with
  `--domain`) or use strict mode. If you run your own `docker-compose.yml`, pass these three variables to the `web`
  service as well, otherwise it treats every peer as untrusted and the hub sees the proxy's address.
- **Cloudflare orange-cloud (`HUB_TRUSTED_PROXY_CLOUDFLARE`).** With the panel's DNS record proxied by Cloudflare,
  Traefik's peer is a Cloudflare edge address, so without this every client looks like Cloudflare and allowlists are
  meaningless. Opt-in (`HUB_TRUSTED_PROXY_CLOUDFLARE=true`, installer `--cloudflare-proxy`; the hub refuses to boot
  without `HUB_TRUSTED_PROXY=true`). The hub then uses `CF-Connecting-IP` as the client IP **only when the hop the
  trusted proxy observed (the rightmost `X-Forwarded-For` entry, i.e. what Traefik saw) is a published Cloudflare
  edge range**, and only if that header is exactly one public IP. Everything else fails closed: a request that did not
  come through Cloudflare (someone hitting the origin directly) keeps its own address and its `CF-Connecting-IP` is
  ignored; a Cloudflare hop with a missing, repeated or malformed `CF-Connecting-IP` yields no address (never the edge
  IP), so an allowlist denies it; a client-supplied leftmost `X-Forwarded-For` entry can never pose as an edge; the TCP
  peer must still be a trusted proxy (private, or listed; strict mode applies). The same verified address feeds the
  PAT allowlist, the terminal and agent gateways, throttling and request logs. The ranges are vendored public data in
  `packages/shared/src/cloudflare-ips.ts` (source: <https://www.cloudflare.com/ips-v4> and `/ips-v6`, date recorded
  in the file). Refresh them with `node scripts/refresh-cloudflare-ips.mjs` (fetches both lists, rejects anything
  malformed or implausibly broad and leaves the file untouched on failure; `--check` exits 1 when the file is stale;
  `--v4-file`/`--v6-file` read local copies for an air-gapped host), then rebuild. If Cloudflare adds a range before
  your next release, add it without a rebuild via `HUB_TRUSTED_PROXY_CLOUDFLARE_EXTRA_CIDRS` (additive to the vendored
  list). A stale list degrades safely: requests from an unlisted edge are attributed to that edge address, never to a
  forgeable header. Not covered: Cloudflare Tunnel (`cloudflared` connects from inside your network, so the hop is not a
  Cloudflare edge range) and Cloudflare in front of the web port with no reverse proxy in between (list the Cloudflare
  ranges in `HUB_TRUSTED_PROXY_CIDRS` in that topology). Do not set `forwardedHeaders.trustedIPs` on the bundled
  Traefik entry points: the hub relies on Traefik reporting the peer it actually saw.
- **Client address in deployed apps.** Every app behind the server's proxy receives `X-Forwarded-For` and `X-Real-Ip`
  rebuilt by Traefik from the hop that connected to it (whatever a client sent in those two is discarded). Other
  client-address headers (`CF-Connecting-IP`, `True-Client-IP`, `X-Client-IP`, `Forwarded` and similar) pass through
  unchanged, so an app must not trust them unless the request provably came through the service that sets them. For a
  domain proxied by Cloudflare, turn on **Only through Cloudflare** in the app's domain options (the `cloudflare` entry of
  the IP allowlist; API `PUT /apps/:id/domain-options` with `"ipAllowlist": ["cloudflare"]`). The proxy then answers
  403 to any hop outside Cloudflare's published edge ranges (the vendored list above), removes the client-address headers
  Cloudflare passes through from the client (`True-Client-IP`, `X-Client-IP`, `X-Cluster-Client-IP`, `Fastly-Client-IP`,
  `Forwarded`, `X-Original-Forwarded-For`, `Client-IP`, `X-Originating-IP`, `X-Remote-IP`, `X-Remote-Addr`,
  `X-ProxyUser-Ip`, `X-Original-Client-IP`, `Forwarded-For`, `X-Forwarded`, `CF-Pseudo-IPv4`, `CF-Connecting-IPv6`,
  `Proxy-Client-IP`, `WL-Proxy-Client-IP`, `HTTP_CLIENT_IP`, and the underscore spellings `CF_Connecting_IP`,
  `True_Client_IP` and `CF_Pseudo_IPv4` that a CGI/WSGI/PHP layer would read as the trusted
  header; with Cloudflare's Pseudo IPv4 on, its two headers are removed as well), and keys the app's rate limit on
  `CF-Connecting-IP`. The app reads the visitor from `CF-Connecting-IP`; `X-Forwarded-For` carries the Cloudflare edge
  address. Other lines of the allowlist stay admitted next to Cloudflare (and can send any header); requests from them
  carry no `CF-Connecting-IP`, so behind the lock they share one rate-limit budget (only the sources the operator listed
  can reach that budget, so nobody outside them can exhaust it).
  - *What the lock does not stop.* Cloudflare's edge addresses are shared by all its customers: someone with their own
    Cloudflare account can point a zone at the server and reach the app through Cloudflare. They cannot fake the
    visitor's address (Cloudflare writes `CF-Connecting-IP`), but the owner's Cloudflare rules (WAF, rate limiting,
    access policies) do not apply to them. For complete protection route the app through the server's Cloudflare Tunnel
    (the tunnel carries only the owner's traffic; the lock itself is refused there).
  - *Authenticated Origin Pulls.* With the lock on, **Require Cloudflare's certificate** (API `"cloudflareAop": true`)
    makes the app's HTTPS routers (its aliases and compose service domains included) require the TLS client certificate
    Cloudflare presents to origins, verified against Cloudflare's origin-pull CA (`origin-pull.cloudflare.net`, valid
    until 2029-11-01, pinned by its SHA-256 fingerprint in the source). A connection without it is refused during the
    TLS handshake, before any HTTP is read, so the gate no longer rests on addresses alone. Turn on Authenticated Origin
    Pulls for the zone in Cloudflare (SSL/TLS > Origin Server) first: with it off there, every visitor gets a TLS error.
    By default it is Cloudflare's zone-level certificate, the same for every Cloudflare customer: it proves the connection
    comes from Cloudflare, not from the owner's account, so the note above still applies. To close that, upload your own
    client certificate to Cloudflare for the zone (Authenticated Origin Pulls with a custom certificate) and paste that
    certificate, or the CA that signed it, into **Your own origin certificate** (API `"cloudflareAopCa"`, up to 5 PEM
    certificates, never a private key). The hub parses each certificate and stores it written again; the app then gets
    its own TLS option in its own file on the proxy (`tugra-origin-<app>-aop`), and only a connection that presents a
    certificate signed by it gets through, so requests through another Cloudflare account are refused as well. It is
    refused without the lock and turned off with it; it applies on the next deploy (a changed certificate shows as a
    pending change).
  - *Where it applies.* The lock is refused for clustered apps (the swarm routing mesh replaces the address),
    tunnel-exposed apps (`cloudflared` connects from inside the server) and servers whose proxy does not take the public
    ports itself. The other direction is refused too, with the locked apps named, so a lock never turns into a silent
    403 for everyone: putting a locked app on a cluster, moving it to a server whose proxy is not public, changing the
    server's proxy bind away from public, starting a Coolify takeover on the server (in place, or a swap-proxy run onto
    it). A clone onto a server whose proxy is not public gets the allowlist without the lock and says so.
  - *When Cloudflare's ranges change.* The ranges are not in the app's proxy labels: they live in one file per server in
    the proxy's watched dynamic-config directory (`/etc/tugra/proxy-dynamic/tugra-cloudflare.yml`, plus
    `tugra-origin-<app id>.yml` for a locked app that also admits its own addresses, since one allowlist must hold both),
    and the labels name those middlewares. Each release vendors the current list (a weekly check fails when Cloudflare's
    published lists no longer match). Shortly after the hub starts, and then every 6 hours, it rewrites the files on each
    server whose locked apps still admit an older list (and every deploy of a domain-routed app rewrites them on its
    server); the proxy picks the new list up at once, and no app or proxy is restarted. A server the hub cannot reach keeps
    the old list (fail-closed: addresses outside it are refused) and the panel marks its apps' lock outdated until it is
    reached; **Apply now** runs the app's normal deploy, which writes the files as well. A locked app whose file is
    missing is not served at all.
  - *Two limits.* Ports an app publishes on the host (extra ports, a domainless app's host port) are reached directly,
    not through the proxy, so neither the allowlist nor the lock applies to them (publish them on `127.0.0.1` with
    **This server only** when nothing outside needs them, API `PUT /apps/:id/extra-ports` with `"bind": "loopback"` and
    `PUT /apps/:id/host-port` with `{"bind": "loopback"}`; Docker opens published ports even when `ufw` blocks them; a
    compose file's own `ports:` are the same, and the app page names the ones published on every address); and
    if Docker on the server does not keep IPv6 client addresses (its default without IPv6 on the bridge), requests
    Cloudflare sends to the server over IPv6 arrive from the bridge address and are refused, so point a locked domain at
    the server's IPv4 address only (an A record, no AAAA).
- **Two-factor auth & sessions.** TOTP 2FA with recovery codes; httpOnly session cookies with CSRF
  protection; `COOKIE_SECURE` + `HUB_TRUSTED_PROXY` for correct handling behind a TLS reverse proxy.
- **Passkeys.** Optional, per account: a passkey signs in without password and 2FA code, so the authenticator must
  verify the person (fingerprint, face or PIN) each time. Adding one needs the password and, with 2FA on, a code. It is
  bound to the exact panel address, and only its public key is stored. Resetting the password by email removes the
  account's passkeys. A reverse proxy of your own in front of the panel must pass the original `Host` header.
- **SSRF protection.** Outbound targets (notifications, registries, git sources, monitors, update checks)
  block private/loopback/link-local addresses by default; LAN targets require an explicit opt-in
  (`NOTIFY_ALLOW_PRIVATE_TARGETS`).
- **Checks from your servers.** A server looks at an address for a monitor only with the permission `probe`, which is off by
  default. Public addresses alone are looked at, over HTTP (GET or HEAD) or at a TCP port: the hub refuses private addresses and
  internal names, and the agent resolves the name itself, connects to the address it has checked, does the same on every
  redirect, and refuses the addresses its own server is known by. It answers with a status and a time, never with content, and limits how many checks it does at once and per
  minute. There is no opt-in for private networks. See [alerts](alerting.md#checks-from-several-places).
- **Registration gating.** After the first owner is created, sign-ups are closed unless the owner enables
  them or issues an invite.

## Containers of tenant apps

Every container Tugra runs for an app shares Docker networks with other apps and with the ingress proxy (`tugra-proxy`, `tugra-net`,
`tugra-apps`). Two rules keep one app from answering for another:

- **Raw sockets are off by default (`NET_RAW`).** Docker gives containers the `NET_RAW` capability, which lets a process forge the source
  address of a packet and send ARP replies. On a shared bridge that is enough to pose as the proxy or as a neighbour's app at the address
  level, whatever names the app is allowed to take. Tugra drops it from **every** container that runs app code: a classic `docker run`
  (image, Git/Dockerfile, previews, apps taken over from Coolify) and its deploy hooks, every service of a compose stack (including the
  hook run), swarm services, and managed databases. Ordinary traffic is unaffected: TCP, UDP, DNS, HTTP and `ping` (Docker lets `ping`
  use unprivileged ICMP sockets) work as before. Build steps (`docker build`) and Tugra's own infrastructure containers are not covered by
  this rule; the helpers already run with `--cap-drop ALL`.
- **Only the instance owner can give it back, per app.** The switch is the owner-only, audited *Allow privileged host options and raw
  sockets* setting of the app (`PUT /apps/:id/allow-privileged-docker-options`, session only, never a token). With it on, the app keeps
  Docker's default capabilities (raw sockets included) and `cap_add: [NET_RAW]` / `--cap-add NET_RAW` are accepted. Nobody else can ask
  for the capability in a compose file or in Docker options; a hub-verified catalog template may carry it only in its reviewed exceptions
  (none do today). A service that adds the capability itself is left as it is: Docker will not drop what a container is told to add.
- **`traefik.*` labels are refused unless the instance owner allows them for the app.** A `traefik.*` label on a container declares
  a router on the shared proxy, for any hostname, so a member could point another team's name at their own container. Nobody can add one
  in Docker options or a compose file unless the instance owner turns on the app's *Allow this app's own traefik.\* labels* setting
  (`PUT /apps/:id/allow-proxy-labels`, session only, never a token, audited). It is separate from the privileged switch above, which does
  not include it. `tugra.*` and `com.docker.*` labels, network and volume labels and `--label-file` stay refused with it on. Turning it
  off clears stored Docker options that need it; a clone or a copy of the app does not inherit it.
- **Compose stacks adopted from Coolify keep their own files until they are taken over.** Tugra does not rewrite a stack it only adopted,
  so the drop is not added to it: an adopted stack keeps `NET_RAW` until you take it over. This is an open exception, not a design goal.
- **Names that belong to Tugra are reserved.** A tenant cannot use `tugra-` / `tugra_` names (the ingress proxy answers to `tugra-proxy`)
  as a compose service name, hostname, link or network alias, or through the Docker options `--hostname`, `-h`, `--network-alias`,
  `--link`, `--name` or the `alias=` field of `--network`, and a compose `container_name` is held to the same rule. The rule cannot be
  excused by an exception or a grace window.
- **What an app's Docker options may not do.** The free-form Docker options of an app refuse `--device`, host namespaces, `--privileged`,
  the Docker socket (`--use-api-socket` included), system folders (`/etc`, `/root`, `/home`, `/var` and the like), relative mount sources,
  volume driver options, a flag Tugra does not know, `--cidfile`, a `--security-opt` that turns confinement off, reads a seccomp profile from a file or changes the
  SELinux type, a volume whose name starts with `tugra-` / `tugra_` unless it is the app's own, another app's private image, a word that
  belongs to no flag, and Tugra-managed networks other than the ones an app reaches through its own settings. The check runs when the
  options are saved and again at every deploy, so options stored earlier that it refuses stop the next deploy with the reason (a clone that
  names a volume of the app it came from included). Only the instance owner can allow this class for an app, with the *Allow privileged host
  options and raw sockets* setting. A variable without a value (`-e NAME`) is refused for everyone: Docker would
  copy it from the agent's own environment. What stays allowed is a trust decision: any other volume name (volumes Tugra did not create carry no
  owner Tugra could check; a name that an app of another project on the server uses in its Docker options, or that a taken-over stack kept, is
  refused when options that newly name it are saved or an app with such options is cloned or moved to the server, and so is `--network` with a network of another project, unless the instance owner saves
  them or the Docker options of an app in the same project name it already) and any host folder outside the system folders. On a shared server, give the app configuration permission only to
  people you trust with its files.
- **Where an app's host folders really lead.** Before an app that binds host folders is started by a deploy or a rollback, the server
  follows each folder through its symbolic links and holds the real path to the same rules as the written one; Docker's own data folder and
  the keys and settings of a Coolify installation are refused too (`/var/mnt` counts as `/mnt` on a system that links the two). A folder may
  also not sit inside another bound folder that a container can write (between two apps of the server as well): bind the same outer folder
  in both places, or make the outer one read-only. A path with a `..` part or a space at its ends is refused. A container that binds the
  whole server (`/`) is not counted as an outer folder, and a read-only outer folder counts as writable where the server leaves a
  disk mounted below it writable (Docker before 25, Linux before 5.12). Compose apps are not covered by this; they have their own check of the
  compose file. Apps the instance owner allowed privileged host options for are not held to it. *Start* and *restart* do not repeat the
  check.
- **Names must be plain ASCII.** Every name an app hands Docker (service, container and network names, hostnames, domain and DNS search
  names, network aliases, both halves of a link, extra-hosts hosts, `network_mode` targets and label keys) may only use ASCII letters,
  digits, `.`, `_` and `-` (label keys: printable ASCII). Docker reads these values with Go's Unicode rules and Tugra's checks run in
  JavaScript, and outside ASCII the two disagree (Go lowercases `İ` to `i` and trims U+0085, JavaScript does neither), so a reserved name
  could otherwise be spelt in a way only Docker recognises. Inside ASCII both read every name the same way, so the reserved-name check is
  exact. Docker options also refuse control and invisible characters anywhere, a flag name Docker does not define, and a `--network`
  field key Docker does not know. This rule cannot be excused either. A compose value written as `${VAR}` is judged on its resolved value
  at every deploy.

**Networks of a project (off by default).** With `PROJECT_NETWORKS=on` in the hub's `.env`, an app Tugra runs with `docker run` also joins a
network of its own project (`tugra-scope-<project id>`) at its next deploy, and answers to its aliases there. This is a first step: the
shared networks stay as they are, so the setting by itself separates nothing, and no connection between apps ends. Compose stacks, swarm
apps, managed databases and apps with a hand-written `--network` do not join it yet, and a preview never does. Each project takes one Docker network per server, and
Docker's default address pools hold about 30 of them: set larger `default-address-pools` in the server's `daemon.json` first when it has
more projects than that. When Docker cannot make the network, the deploy stops with the reason and the running version stays. Turning
the setting off again takes effect at each app's next deploy; the empty networks are left on the server.

**What shares a network.** `GET /admin/policy/network-reach?serverId=…` (instance owner, session only) lists, for every app of a server, how
many apps and databases of other projects share a Docker network with it, and which of them its variables, database links or compose text
point at. It reads the hub's records only and never returns a value. Swarm apps, networks attached by hand on the server and addresses an
app builds in its own code are not in it.

Upgrading: apps lose `NET_RAW` the next time they are deployed (nothing is restarted by the upgrade itself), and every compose app gets a
small Tugra override file on its next deploy. If an app really needs raw sockets (a network scanner, a VPN that opens its own raw
sockets), the owner turns the switch on for that app.

## Post-quantum SSH on your servers

A recorded SSH session can be opened years later if the key exchange that protected it is broken by then. OpenSSH answers this with hybrid
key exchanges (ML-KEM or NTRU Prime together with X25519), and recent versions already prefer them. *Server → Maintenance → Post-quantum SSH
only* makes a server's sshd accept nothing else. It is off until you turn it on, and an update of Tugra never changes a server's sshd.

1. **Check this server** reads what sshd offers now, what would stay and go, and who logged in over SSH in the last 30 days, as far as the
   server's journal goes.
2. **Start a 15-minute trial** writes one file, `/etc/ssh/sshd_config.d/00-tugra-kex.conf`, and reloads sshd. Before that the
   server itself is set up to take the file away again: a timer after 15 minutes, and a unit at boot if it restarts meanwhile. Losing the
   connection to the hub does not lock you out. When sshd refuses the
   file, another line of its configuration wins, or a test connection from the server to itself no longer gets through, the setting is taken
   back at once.
3. Connect with every machine and tool that uses the server, then **Keep it** or **Undo**. Undo works at any later time: it removes the file
   and reloads sshd. By hand, the same is `rm /etc/ssh/sshd_config.d/00-tugra-kex.conf`, then `systemctl reload ssh` (`sshd` on RHEL).

What to know before the trial:

- The server needs OpenSSH 8.9 or newer, systemd, and an `sshd_config` that reads `/etc/ssh/sshd_config.d/*.conf`.
- OpenSSH 8.9 or newer and PuTTY 0.78 or newer can connect. Older clients cannot, nor can tools whose own SSH library lacks these key
  exchanges. libssh2 up to 1.11.1 is one of those, and `curl` often uses it for `sftp://`.
- Tugra's SFTP backups use such a client. The trial is refused while an SFTP backup destination of the server's team points at this server's
  sshd. Destinations of other teams do not refuse it: their number is shown before the trial, and their backups fail while the setting is on.
- Open sessions stay open. Tugra's agent does not use SSH.

The SSH connections Tugra itself opens (Git over SSH, for example) keep OpenSSH's defaults: they use a hybrid key exchange when the other side
has one, and still reach an older Git server.

## Seeing where you stand

*Domains → Check domain* says whether the address visitors connect to takes the hybrid key exchange `X25519MLKEM768`: yes, no, or not
known. "Not known" is shown when the hub cannot ask (its own OpenSSL is older than 3.5, the address does not answer in time or cannot be
reached) and never stands for "no". Behind Cloudflare the answer is about Cloudflare's edge; the connection from Cloudflare to your server
is not checked, and the zone's settings are not read.

*Server → Maintenance → Algorithm inventory* lists what sshd offers (key exchange, host key algorithms, ciphers, MACs), the types and
sizes of its host keys and of the certificates in the proxy's ACME storage, and the type of the agent's identity key. Each line reads
post-quantum hybrid, classical or unknown. It only looks: private keys are not read, and nothing on the server is changed (an sshd that
is started on demand may get its empty `/run/sshd` directory).

## Outbound connections

Every connection a Tugra hub can make, with its default state and off-switch. Nothing here carries app
secrets, server names, IPs or personal data unless noted.

| Connection | Default | Off-switch / opt-in | Where in code |
| --- | --- | --- | --- |
| Agent ↔ hub (WSS, signed commands) | On (core function) | n/a — the product | `agent-gateway/`, `scripts/agent-bootstrap` |
| **Anonymous usage stats** → `TUGRA_STATS_URL` (default `api.tugra.io`) | **On (opt-out)** | `TUGRA_STATS=0` / `install.sh --no-stats` / Settings toggle | `telemetry/telemetry.service.ts` |
| Signed update-manifest check → `UPDATE_MANIFEST_URL` (default `simeraycom.github.io/tugra/versions.json`) | **On (opt-out)** — hourly + on panel open; ~2 KB GET, no identifiers. Applying an update makes the sidecar GET the same manifest (or the release's signed `releases/<version>/RELEASE.json`) and the release's signed `host/<version>/` compose/script files from the same origin (only on an actual update, no identifiers) | `TUGRA_UPDATE_CHECKS=0` / `install.sh --no-update-checks`; interval `UPDATE_CHECK_INTERVAL_MIN` | `update/update-check.scheduler.service.ts`, `update/update.service.ts`, `scripts/lib/hostfiles.sh` |
| ACME / Let's Encrypt (issue TLS certs) | Only when you enable SSL for a domain | per-app/domain | `dns/`, `deploy/` |
| App favicon for the resource icon → the app's own configured domain | Only when the panel shows an app with a domain; cached 7 days | public addresses only, 100 KB cap, 3 s timeout; the browser never contacts the site | `applications/favicon-fetcher.ts` |
| Remote template catalog | Off — opt-in, signature-verified | `CATALOG_SOURCE_URL` + `CATALOG_PUBLISHER_KEY` | `catalog/` |
| AI deploy-log analysis → Anthropic (the end of one deployment log, with the app's known secret values and secret-looking assignments hidden) | Off — opt-in, and only when somebody pressed *Analyze with AI*, saw the text and sent it | `ANTHROPIC_API_KEY` | `deploy/` |
| Notifications / registries / git / monitors | Only what you configure; SSRF-guarded | per-resource; `NOTIFY_ALLOW_PRIVATE_TARGETS` for LAN | `notifications/`, `registries/`, `git-sources/`, `monitors/` |
| Checks from several places → the monitor's own address, from the servers you chose | Off until a server has the permission `probe` and a monitor names it | per-server and per-monitor; public addresses only | `monitors/points/`, agent `internal/probe/` |

### What the usage stats send

One `POST https://api.tugra.io/v1/hubs/report` per day (the first about a minute after boot), JSON body:

```json
{
  "v": 1,
  "hubId": "<first 32 hex chars of sha256(public key)>",
  "publicKey": "<base64url ed25519 public key, 32 bytes>",
  "sentAt": "<ISO-8601 UTC time>",
  "version": "<Tugra version>",
  "counts": { "servers": 0, "applications": 0, "databases": 0, "services": 0, "teams": 0, "users": 0 },
  "features": {
    "channel": "stable", "edition": "community", "platform": "linux", "arch": "x64", "nodeMajor": 22,
    "deployments": 0, "clusters": 0, "monitors": 0
  }
}
```

- `services` counts compose stacks; `applications` counts every other app.
- The hub generates an ed25519 key pair once. The private key is stored encrypted with the hub's secrets
  key and never leaves the hub. The header `X-Tugra-Signature` carries the base64url signature over the
  exact request body, so the receiver can check that reports with the same `hubId` come from the same hub.
- Nothing else is sent: no IP, hostname, domain, email, app, server or team name, and the receiver does not
  store the sender's IP.
- Turn it off with `TUGRA_STATS=0` (a hard off: the hub never starts the sender), `install.sh --no-stats`,
  or the toggle in **Settings → Anonymous usage stats**, which also shows the exact report, can send it on
  demand and can replace the hub identity.

## Self-update security

The one-click / auto self-update runs through a deliberately minimal `tugra-updater` sidecar with a fixed
command set; the hub verifies the release manifest's ed25519 signature and refuses downgrades/channel-skips
before queueing anything. The sidecar then checks the signed release metadata again by itself and installs only the image
digests it finds there, whatever the queued job says, and for an official release only images that this repository's release
workflow built (their Sigstore attestation). The release's compose file and scripts are held to the same proof before they replace yours. The same verified manifest supplies the per-arch agent image digests, so with checks on
new agent installs are digest-pinned by default. The sidecar's docker-socket surface is documented in
[SECURITY.md](../SECURITY.md); the publisher/signing side (how the signed manifest is produced) is in
[Releasing](RELEASING.md).

## One-click migrator security

The [one-click Coolify data migrator](coolify-migration.md) treats the source host as **untrusted**. It is
authenticated by a **one-time token** (256-bit, 1-hour TTL, SHA-256-hashed at rest, scoped to a single
import operation, revoked on cancel/rollback). The token rides the shell environment and a bare
`-e TUGRA_MIGRATION_TOKEN` — **never a command-line argument** — and every migration destination is resolved
server-side from the operation, so the host never names a target. The migrator itself runs as a **one-shot
`--cap-drop ALL --read-only` container** with no inbound ports and the Docker socket as its only mount;
database passwords are read locally and used only inside the source container, so **no credential reaches the
hub**. The hub independently computes each artifact's sha256 + size, re-authorizes the actor on every request,
and serves the staged dump to the target agent only over a signed, sha256-bound, short-lived URL on a trusted
origin. The `curl | sh` bootstrap and the root-equivalent socket mount on the source host are described in the
[migration runbook](coolify-migration.md#security-model).

## App move security

An [app move](../CHANGELOG.md) copies a volume from one agent to another through the hub, in bounded, memory-only relayed
parts. Each part is moved over a **signed relay path** (an id, an expiry of at most 10 minutes and an HMAC), single use per
role and bound to the part's exact size and SHA-256; the hub never persists the data, and both ends verify length and
hash. The credential is handed to `curl` through a private (0600) config file that is removed on exit, never as a curl
argument. **Known limit:** the agent runs every hub command as `bash -c <script>`, so the script text, and with it the
(base64-encoded) relay path, is still visible in the shell's command line to a local user of the agent host until the
part finishes. Such a user could fetch a part first (the transfer then fails and the move rolls back, the app is
restored) or push junk (a SHA-256 mismatch), and would obtain one unencrypted gzipped volume part. Closing this needs the
agent to receive the credential out of band (a signed command field exported as an environment variable); until then,
treat the agent hosts of a move as trusted, as you already do for anything an agent runs. The agent's own hub origin
(`TUGRA_HUB_ORIGIN`) is derived from its configuration, never from the hub's message.

## Editions & licensing boundary

The proprietary Pro/Cloud layer lives outside this repository; the edition is a build-time signal, not a
runtime toggle. See [Open-core & editions](open-core.md).

## Supported versions

Only the latest `main` receives security fixes. See the
[security policy](../SECURITY.md) for the current support statement.

## Rotating the secrets key

Stored secrets are encrypted with **data keys**: random keys the hub generates and keeps in Postgres, each one
wrapped (encrypted) under your `SECRETS_ENCRYPTION_KEY`. Every ciphertext records the id of the key it was
written with, so the hub can hold several keys at once, read old values through their old keys and write new
values under the new one while it keeps running. A database dump on its own holds no usable key: without the
`.env` passphrase the wrapped data keys open nothing.

### Rotate the data key (no restart, no `.env` change)

1. Settings → Instance → Security → **Secrets encryption key** → **Rotate key**. Leave **Re-encrypt everything
   now** ticked.
2. The hub makes a new random key active immediately. New writes use it; every old value stays readable.
3. The re-encrypt job rewrites each stored secret under the new key (resumable; **Re-encrypt now** runs it
   again if it was interrupted). The **Keys** list shows how many secrets each key still protects.
4. Once a replaced key protects nothing (and a minute has passed so every process has switched), **Retire** it.
   A retired key is unloaded but its wrapped copy stays in the database, so **Restore** brings it back if you
   find an old value that still needs it.

A fresh install has no data keys: the hub behaves exactly as before, with `SECRETS_ENCRYPTION_KEY` as the
encryption key, until an owner first clicks **Rotate key**.

Rotating the data key does **not** rotate `SECRETS_ENCRYPTION_KEY`. That passphrase stays the root of trust: it
unwraps the data keys at boot, signs the hub-backup `.gpg` passphrase, and is the only thing that opens a
restored database dump. Two-factor recovery codes, hub-backup `.gpg` files, file-transfer and migration-import
signatures are tied to the `.env` key and are unaffected by a data-key rotation.

**Rolling back to an older Tugra release.** After the first rotation, a release that predates the key ring
cannot read values stored under a data key. Before downgrading (or running `update.sh` recovery across such a
version), click **Back to .env key** on the same card and wait for the re-encrypt to finish; the card then shows
every secret is under the `.env` key and the downgrade is safe.

### Rotate the `.env` passphrase (root key)

Changing the root passphrase itself is still a manual, restart-based flow:

1. Generate a new passphrase (e.g. `openssl rand -base64 24`).
2. In the repo-root `.env`: move the old value to `SECRETS_ENCRYPTION_KEY_PREVIOUS` and put the new one in
   `SECRETS_ENCRYPTION_KEY`. Several previous keys may be listed, comma-separated.
3. Restart the hub (`docker compose --env-file .env -f deploy/docker-compose.yml up -d hub-api`). It boots,
   reads old secrets through the previous key and writes new ones with the current key. **If you use rotated
   data keys, the hub re-wraps them under the new passphrase automatically at boot**, so no data-key row needs
   re-encrypting.
4. Settings → Instance → Security → **Secrets encryption key** → **Re-encrypt now** moves any value that was
   written directly under the old `.env` key. The card shows how many values are still on an old key, per table.
5. When the card says every secret is under the current key, remove `SECRETS_ENCRYPTION_KEY_PREVIOUS` and
   restart once more. Keep the old passphrase in your password manager until every backup taken **before** the
   rotation is obsolete: restoring a pre-rotation backup (Postgres dump, volume bundle or in-app `.gpg`) under
   the current `.env` needs the old passphrase back in `SECRETS_ENCRYPTION_KEY_PREVIOUS`, otherwise its secrets
   are reported unreadable. In-app `.gpg` backups also derive their gpg passphrase from the key that was current
   when they were taken (see [disaster recovery](disaster-recovery.md)). A data key that you retired **before**
   changing the passphrase is wrapped under the old passphrase only: **Restore** reports `no_root` until the
   old passphrase is back in `SECRETS_ENCRYPTION_KEY_PREVIOUS`.

Three different keys protect backups; do not confuse them:

| Key | What it is | Protects | Where it lives |
|---|---|---|---|
| Master key (`SECRETS_ENCRYPTION_KEY`) | Your `.env` passphrase | Every secret stored in Postgres, including the destination data keys below | `.env` (you) |
| Destination data key | Random 256-bit key generated when an encrypted backup destination is created (on by default) | The database and volume backups written to that destination (gpg AES-256) | Postgres, encrypted under the master key; shown once at creation; exportable by the instance owner |
| Hub backup key | `HMAC-SHA256(SECRETS_ENCRYPTION_KEY, "tugra-hub-backup-v1")`, derived on demand | The in-app control-plane (hub) backup | Never stored; recomputed from `.env` |

The hub backup contains the destination rows, so the chain is `.env -> hub dump -> destination rows -> destination
keys -> S3 objects`. Losing the `.env` loses all of it, so keep it offsite (see [disaster recovery](disaster-recovery.md)).
The gpg passphrase is passed on the command line of the backup process on the backup host (visible to other root
processes there); that is unchanged.

Notes:
- Two-factor **recovery codes** are stored as keyed hashes and cannot be rewritten (the code itself is never
  stored). They keep working while the previous key is configured; users should regenerate them before it is
  removed — the card tells you how many were issued before the rotation.
- A secret written with a key that is no longer configured is reported as **unreadable** (never silently
  dropped): add that key back to `SECRETS_ENCRYPTION_KEY_PREVIOUS` and re-encrypt, or re-enter the value.
- The importer's one-time migration tokens and in-flight imports are derived from the current key: finish or
  restart an import across a rotation.

