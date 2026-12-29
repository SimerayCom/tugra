# API

Tugra exposes a versioned REST API that powers the web UI and the [`tugra` CLI](cli.md), and that you
can drive directly from scripts or your own tools.

## Overview

- Base path: **`/api/v1`** (a stable contract; the OpenAPI `info.version` is `1.0.0`, independent of the
  build version).
- More than 800 endpoints covering servers, applications (incl. one-click domain DNS setup), databases, backups,
  deployments, monitors, notification channels, registries, Git sources, cloud & DNS credentials, teams,
  the audit log, saved views, projects, the Coolify import (connect · plan · services preview · apply · migration token),
  the app-store template catalog and instance settings.
- The committed contract lives at [`apps/hub-api/openapi.json`](../apps/hub-api/openapi.json).
- The one-click data migrator's **ingest** routes (`/api/v1/import/migration/*`) are authenticated by a
  one-time token, not a PAT (the agent's artifact-download route `import/migration/dl/*` by a signed,
  short-lived URL instead), and are intentionally excluded from the OpenAPI contract. Minting that token
  (`POST /import/operations/{opId}/migration-token`) needs the `deploy` + `read:secrets` scopes — see
  [Migrating from Coolify](coolify-migration.md#one-click-data-migration).

## Interactive docs & spec

- **Swagger UI:** `GET /api/docs` — browse and try endpoints against a running hub.
- **OpenAPI JSON:** `GET /api/v1/openapi.json` — the machine-readable spec (feed it to a client generator).

## Stability

The committed [`openapi.json`](../apps/hub-api/openapi.json) is the contract. CI enforces it two ways: a
drift-guard fails if the spec stops matching the code, and an [oasdiff](https://github.com/oasdiff/oasdiff)
breaking-change check fails a pull request that removes or incompatibly alters a shipped endpoint. A breaking
change therefore has to be made deliberately: mark the old shape `deprecated` in the spec (an `x-sunset` date
pins the transition window) and keep serving it, or introduce the new shape under a new API version — rather
than an incompatible change slipping in by accident. (oasdiff only permits a later removal once the endpoint
has been deprecated.)

## Authentication

Two schemes:

- **Personal access token (PAT)** — send `Authorization: Bearer tugra_pat_…`. Mint a token in the web UI
  under **Settings → API tokens**; the CLI and external tools use PATs. Tokens cannot be minted through the
  API itself (no self-mint) — they're created in the UI and copied once.
- **Session cookie** (`tg_access`) — used by the web app after you sign in. Browser sessions are not
  scope-limited.

## Scopes

Every PAT carries a set of scopes; a request needs the scope its route requires.

| Scope | Grants |
|---|---|
| `read` | Read-only access (implied by any other scope). |
| `write` | Create and modify resources. Creating an app with `deploy: true` also needs `deploy`. |
| `deploy` | Deploy, restart, run backups, apply updates, reboot or schedule a reboot of a server, power a cloud-linked server at its provider. |
| `read:secrets` | Read decrypted secret values (env vars, connection strings) and an app's logs as they are. |
| `read:logs` | Read an app's container logs (`GET /apps/{id}/logs`, `GET /apps/{id}/logs/history` and the matching MCP tools) with its known secret values shown as `••••`: the app's env, the team's shared variables, linked database URLs, build args and secrets, git and registry credentials, values from a secret store, and the password of any URL and bearer tokens. Values shorter than 8 characters and plain numbers are not hidden, except a password in a URL or a secret from a store: that is hidden from 4 characters on where it stands alone. A secret the app prints in another form (encoded, split) is not recognised. Build and deploy logs (`GET /apps/{id}/deployments`, `GET /apps/{id}/deployments/{depId}`, `GET /apps/{id}/archived-deployments/{depId}/log` and the `get_deployment_log` tool) are readable the same way; there the commit message and config changes are masked too, and so is whatever is assigned to a secret-looking name (`PASSWORD=…`, `token: …`). Live log streams, log downloads and the AI analysis of a log still need `read:secrets`. What an AI analysis would send (`GET /apps/{id}/deployments/{depId}/analysis-preview`) is always masked and needs `read:logs` only. `read:secrets` covers `read:logs`. |
| `tests` | Start and cancel [test runs](test-runs.md) of the profiles a person set up, and read what `read` allows. It cannot change a profile, deploy or read a log: add `read:logs` for what a test printed. |
| `delete` | Delete an app, a database, a backup, a monitor or a scheduled task. Every other delete still needs `admin`. Personal tokens only: an OAuth (MCP) client is never granted it. |
| `admin` | Everything, including every delete. |

Routes without an explicit requirement use a method default: `GET` → `read`, `POST/PUT/PATCH` → `write`,
`DELETE` → `admin`. `admin` (and the wildcard a browser session holds) satisfies any requirement. A refusal for a
missing scope is `403` with the message `insufficient token scope`, plus `requiredScopes` (what the route needs) and
`missingScopes` (what the token lacks) in the body.

Teams, notification channels, registries, Git sources, cloud credentials, DNS credentials, the audit log and
saved views accept PATs as well as browser sessions (reads need `read`, mutations `write`, deletes `admin`;
secret-bearing reads such as team invite tokens need `read:secrets`, and privileged team mutations — invites,
role and member-access changes — need `admin`). Personal-access-token *management* itself stays session-only
(a PAT cannot mint, list or revoke tokens).

## Tokens limited to one project

**Settings → API tokens → Create token → Read-only, one project** makes a token that reads a single project. It holds `read`, and `read:logs`
if you allow it; no other scope can be added. It works on these routes only, and every other route answers `403` with the code
`project_token_not_allowed`:

| Scope | Routes |
|---|---|
| `read` | `GET /projects`, `GET /projects/{id}`, `GET /apps`, `GET /apps/{id}`, `GET /databases`, `GET /databases/{id}`, `POST /mcp` |
| `read:logs` | `GET /apps/{id}/deployments`, `GET /apps/{id}/deployments/{depId}`, `GET /apps/{id}/logs`, `GET /apps/{id}/logs/history` |

Over MCP it has `list_applications`, `get_application`, `list_databases` and `get_database`, and with `read:logs` also `list_deployments`,
`get_deployment_log`, `get_app_logs` and `search_app_logs`. In the CLI it can run `tugra apps ls`, `tugra apps logs` and `tugra db ls`.

Answers carry a fixed set of fields: connection details, commands, mounts, webhook and registry settings are left out. The token never sees
more than its owner does, and it stops working when the project is deleted. To change its project, create a new one.

## Instance gating

The instance owner can restrict API (PAT) access without affecting the web app:

- **`apiEnabled`** — a kill-switch. When off, all PATs are rejected; browser sessions keep working.
- **`apiAllowedIps`** — an allowlist of IPs/CIDRs. When set, PAT requests from other addresses are refused
  (honoring `HUB_TRUSTED_PROXY` for the observed source IP).

Both are managed under **Settings → API access**.

## Rate limits

Every personal-access-token request is counted against a per-token budget (a fixed window in Redis, separate
from the coarse global per-IP throttle). Each response carries:

- `X-RateLimit-Limit` — the budget per window.
- `X-RateLimit-Remaining` — requests left in the current window.
- `X-RateLimit-Reset` — Unix time (seconds) when the window resets.

Over budget returns `429 Too Many Requests` with a `Retry-After` (seconds) header. Browser sessions are not
per-token limited. The budget and window default to 300 requests / 60s and are set with the `API_RATE_LIMIT`
and `API_RATE_WINDOW_SEC` environment variables; a Redis outage fails open (requests are allowed, not blocked).

This per-token budget is a second dimension on top of a global **per-IP** throttle (120 requests/min). For a
client calling from a single IP the per-IP throttle is the binding limit; the per-token budget exists to bound a
leaked token spread across many IPs. If you drive the API hard from one host, set `API_RATE_LIMIT` with the
per-IP throttle in mind.

## Idempotency

Send an `Idempotency-Key: <unique-value>` header on a `POST` (e.g. creating an app or triggering a deploy) and
a safe retry won't run twice. The first request with a given key executes and its result is stored for 24h;
a retry with the same key replays that exact status + body instead of re-running, and a second request that
arrives while the first is still in flight gets `409`. Keys are scoped to your account + the method + the path.
It's opt-in (no header → normal behaviour) and fails open (a Redis outage just runs the request).

## Errors

Every error response shares one shape (the `ApiError` schema in the OpenAPI document):

```json
{ "statusCode": 404, "error": "Not Found", "message": "application not found" }
```

- `statusCode` — the HTTP status, repeated in the body.
- `error` — the status reason phrase.
- `message` — a human-readable message, **or an array of messages**: field-validation failures (`400`)
  return `message` as a list of `"field: reason"` strings.

The HTTP status is authoritative (`401` unauthenticated, `403` authenticated-but-forbidden, `404` not found,
`409` conflict, `423` locked, `429` rate-limited, …). A `429` also carries `Retry-After` and the
`X-RateLimit-*` headers. Server-side faults return a generic `500` (`"Internal server error"`) — details are
logged on the server and never leaked in the response.

Two surfaces use their own error format by design: the [MCP endpoint](#mcp-server) returns JSON-RPC error
objects, and the browser OAuth/OIDC callbacks redirect with an `?error=` query string instead of a JSON body.

## Pagination

Collection list endpoints (`GET /apps`, `/servers`, `/databases`, `/projects`, `/teams`, `/monitors`,
`/channels`, `/registries`, `/git-sources`, `/cloud-credentials`, `/dns-credentials`, `/backup-destinations`,
`/shared-variables`, `/saved-views`, `/apps/domains`) accept an **opt-in** `?limit`:

- Without `?limit` the endpoint returns the full array exactly as before — pagination changes nothing.
- With `?limit=N` (1–200; larger is clamped) the response is the first `N` items, plus headers:
  - `X-Total-Count` — the total number of items you can see.
  - `X-Limit` — the effective page size (so you can tell a clamp happened).
  - `X-Next-Cursor` — an **opaque** cursor for the next page, present only when more items remain.
- Pass it back as `?cursor=<value>` (together with the same `?limit`) to fetch the next page. Combine with
  `?q=` to paginate a filtered list.

The body shape never changes — it's always a bare array — so this is backward-compatible. An invalid
`?limit` (not a positive integer) is ignored and the full list is returned; the absence of `X-Limit` tells
you pagination was not applied. The cursor is a **positional offset** and is treated as opaque (its format
may change). Cursors are offset-based; for a consistent listing, avoid concurrent writes.

## Routing notes

The `/api/v1` prefix applies to all REST routes except a few bare, unversioned endpoints —
`/health`, `/version`, `/install/agent.sh`, the `/webhooks/*` receivers and `/auth/oauth/github(/callback)`
— which external systems call at fixed paths. The `/agent` and `/terminal` WebSocket upgrades are separate
and unprefixed.

## Backup destinations and schedules

- `POST /backup-destinations` **encrypts by default** (AES-256, gpg symmetric; S3, SFTP and LOCAL): omit
  `encryptionEnabled` or send `true` and a random data key is generated. The response is the destination plus
  `recoveryKey`, the plaintext key, **returned exactly once**. It is `null` when you send `encryptionEnabled: false`,
  it is never part of `GET` responses, and the response is sent with `Cache-Control: no-store`. A personal access
  token gets it too, so automation can capture it. (Responses replayed through an `Idempotency-Key` are kept
  encrypted in Redis for 24 hours and carry the same key to the same caller.) Encryption cannot be changed after
  creation.
- An `SFTP` destination takes `sftpHost`, `sftpPort` (default 22), `sftpUsername`, exactly one of `sftpPassword` /
  `sftpPrivateKey` (unencrypted; ed25519 or ECDSA, an RSA key works only with a server that still accepts `ssh-rsa`), `sftpPath` and `sftpHostKey` (the server's SHA256 host key fingerprint).
  `POST /backup-destinations/sftp-host-key` `{teamId, host, port}` reads that fingerprint from an online server of
  the team, without logging in, so it can be compared before saving. The password and key are never returned.
  Point-in-time recovery, export URLs, object backups and project moves do not work with SFTP.
- `POST /backup-destinations/{id}/test` checks S3 reachability (SFTP: writes, renames and removes a small file) and, for an encrypted destination, round-trips a
  canary through gpg on an online server; the result has `encryption: "OK" | "FAILED" | "SKIPPED"`.
- `DELETE /backup-destinations/{id}` returns 409 while an encrypted destination still has successful backups; pass
  `?discardBackups=true` to confirm that the key will be destroyed.
- `PUT /apps/{id}/volume-backups/config` takes `enabled`, `intervalHours` or `cron` (an enabled schedule needs one;
  a cron wins and may fire at most hourly), `retention`, `retentionDays`, `maxSizeGb` and `destinationId`. `null`
  clears `cron`, `retentionDays` and `maxSizeGb`; leaving them out keeps the stored value. `GET` on the same path
  returns the config, the per-volume policies, the next cron run and the storage usage per size pool.
  `PUT`/`DELETE /apps/{id}/volume-backups/policies/{volumeName}` set or remove one volume's own schedule, on/off
  state and retention (empty fields inherit the app's).
- Database backup config (`PUT /databases/{id}/backup-config`) and the hub backup (`PUT /instance/backup`) accept
  `maxSizeGb`; the hub backup also accepts `cron` and `retentionDays`. Size limits are in GiB. Prune removes the
  oldest backups beyond the count, age or size limit and always keeps the newest.
- `GET /backup-schedules/preview?cron=<expr>&count=<1..10>` returns `{ valid, error?, timezone, nextRuns, minGapSeconds }`
  (an invalid cron is `valid: false`, not an error). Cron schedules fire in the hub's timezone.
- `POST /instance/backup/destination-keys/export` (instance owner session, 5 per hour) takes `{ passphrase }`
  (12+ characters) and returns a sealed key file as `contentBase64`; see
  [disaster recovery](disaster-recovery.md#recovering-destination-keys).

## Cloud server operations (out of band)

A server linked to its cloud server can be acted on through the provider, without its agent. All routes need the
`servers:ops` team permission. `GET /servers/:id/oob` says in `features` what the provider offers: `rescue` and
`console` (Hetzner), `snapshots`, `firewalls` and `upgradeOffers` (Contabo). An operation the provider does not offer
is a `400` with code `oob_not_offered`.

| Endpoint | Scope | Notes |
| --- | --- | --- |
| `GET /servers/:id/oob/snapshots` | `deploy` | The server's snapshots. |
| `POST /servers/:id/oob/snapshots` | `deploy` | `name` (letters, numbers, spaces, dashes; up to 30), optional `description`. |
| `DELETE /servers/:id/oob/snapshots/:snapshotId` | `admin` | `confirmName` = the snapshot's name (its id when it has none). |
| `POST /servers/:id/oob/snapshots/:snapshotId/rollback` | `admin` | `confirmName` = the server's name. Everything written since the snapshot is lost, newer snapshots included. |
| `GET /servers/:id/oob/firewalls` | `deploy` | The account's firewalls with their inbound rules; `assigned` says whether this server is on it, `risks` what it could cut (`ssh`, `replies`). |
| `POST /servers/:id/oob/firewalls/:firewallId/assign` | `deploy` | `confirmName` = the server's name. With a risk also `acceptAccessRisk: true`, else `409` `oob_firewall_access_risk`. |
| `POST /servers/:id/oob/firewalls/:firewallId/unassign` | `deploy` | `confirmName` = the server's name. |
| `GET /servers/:id/oob/upgrade-offers` | `deploy` | Read only. The prices are the provider's numbers, without a currency or billing period. |

Firewall rules are not created or changed through Tugra, and Tugra never orders, upgrades or cancels a server.

## Image vulnerability scan

Off until the owner turns it on in the panel's settings. Tugra then reads the package list of each app container (Debian
and Alpine images) and compares it on the hub with the public OSV data; no package, image or app name leaves the install.

| Endpoint | Scope | Notes |
| --- | --- | --- |
| `GET /image-scan/apps?teamId=` | `read` | Every scanned app you can see, with its counts by severity. |
| `GET /image-scan/apps/:id` | `read` | One app's containers with their advisories. `listStale: true` means the list of advisories is older than three days, `matchedAt` is its date. `status` is `ok`, `pending`, `uncovered` (no data for that distribution), `empty` (no system packages) or `failed`; only `ok` with no advisory and `listStale: false` means none is known. `libraries` has the npm and Python packages with a `status` of their own. |
| `POST /image-scan/apps/:id/scan` | `deploy` | Read the app's containers now; `409` while the scan is off. |

## DNS auto-setup (custom domains)

Point a custom domain at an app in one call, using a team DNS credential (Cloudflare,
DigitalOcean or Contabo). Store the credential first, then drive the app-domain routes. The API token is verified
before it is saved, stored encrypted, and never returned by any response.

| Method & path | Scope | What it does |
|---|---|---|
| `GET /dns-credentials` | `read` | List the team's DNS credentials (never the token). |
| `POST /dns-credentials` | `write` | Store a credential (`teamId`, `name`, `provider`: `cloudflare`, `digitalocean` or `contabo`, `apiToken`, optional `cfAccountId` for Cloudflare; Contabo takes `contabo` with `clientId`, `clientSecret`, `apiUser` and `apiPassword` instead of `apiToken`); needs the `integrations` team permission. |
| `PUT /dns-credentials/:id` | `write` | Rename / replace the token. |
| `POST /dns-credentials/:id/test` | `write` | Re-verify the stored token against its provider. |
| `DELETE /dns-credentials/:id` | `admin` | Remove a credential. |
| `POST /apps/:id/domain/auto-setup` | `deploy` | Create the apex `A`/`AAAA` (+ optional `www` `CNAME`) records and wire the app's HTTPS. Body: `domain`, optional `credentialId` (defaults to the team's single credential, or its single Cloudflare one), `includeWww` (default true), `overwrite` (default false), `dryRun`. `dryRun:true` returns the plan without writing. Records are created **DNS-only** (never proxied). A record that already points elsewhere, or a type-incompatible record (a `CNAME` where an `A` is wanted), is reported as a conflict and only replaced when `overwrite:true`; `TXT`/`MX` records are never touched. |
| `GET /apps/:id/domain/manual-records?domain=&includeWww=` | `read` | The copy-paste records to create by hand at any other DNS provider (no provider is called). |
| `POST /apps/:id/domain/verify?hostname=` | `read` | A live public-DNS lookup reporting whether the domain resolves to the app (`active` / `pending` / `error`). Side-effect-free. |
| `DELETE /apps/:id/domain/dns?hostname=` | `deploy` | Remove the records Tugra created for the domain (only records it created; never a pre-existing one). |

The same flow is available from the CLI (`tugra apps domain`) and from the `setup_app_domain` / `verify_app_domain` MCP tools.

## App variables

| Method & path | Scope | What it does |
|---|---|---|
| `GET /apps/:id/env` | `read:secrets` | The app's variables with their values. A write-only variable is missing here; `env-flags` names it. The read is recorded in the audit log. |
| `PUT /apps/:id/env` | `write` | Replace them. Body: `env` (every variable you can read), optional `flags`, optional `writeOnly` (names from now on write-only; left out, the marks stay) and optional `remove` (write-only variables to delete). A write-only variable that is in neither `env` nor `remove` keeps its value, so a client that reads, changes and writes back deletes nothing it did not see. |
| `GET /apps/:id/env-flags` | `read:secrets` | The flags of each variable, the names of the write-only ones (`writeOnly`), and when each value was set and last read (`history`; `null` when that is not known). |
| `GET /variable-rotation?teamId=` | `read:secrets` | Every variable you may set in the team, of apps and shared ones, with the age of its value and its last read, the oldest first. Names only. |

`POST /shared-variables` takes `writeOnly` too. Such a variable has `value: null` in every answer.

## Database links

Attach a managed database to an app so its connection URI is injected into the app's runtime env
automatically, recomputed on every deploy (a changed DB host/credential propagates without re-saving env).

| Endpoint | Perm | Notes |
| --- | --- | --- |
| `GET /apps/:id/database-links` | read | The app's links — **never** the URI/host/password, only each link's `envVar`, DB name/engine, `route`, `shadowedBy` and status. A DB the caller can't access is a `restricted` placeholder. |
| `POST /apps/:id/database-links` | `apps:config` + `databases` | Link a database. Body: `databaseId`, optional `envVar` (defaults to the engine's `DATABASE_URL`/`REDIS_URL`/…; a collision derives `<SLUG>_<DEFAULT>`), optional `adoptEnv` (remove a literal app-env key so the link isn't shadowed). The DB must be in the app's team (a miss is `404`, not `403`). Auto-joins the managed-DB network. v1 is **same-server, non-swarm apps**: classic apps, and compose apps Tugra manages (the platform joins their containers to the managed-DB network after `up`; the compose file never names it, and `tugra-`/`tugra_` names stay reserved). A compose stack still adopted from Coolify is refused until it is taken over. An ineligible topology is refused with a reason. |
| `DELETE /apps/:id/database-links/:linkId` | `apps:config` | Unlink. Deleting a database that still has links is refused (`409`, naming the apps). |

Takes effect on the next deploy; unlinking or rotating a DB password does not revoke access until you redeploy.

## App store (template catalog)

Browse the built-in template catalog and deploy from it over the API. The catalog is public, non-secret
metadata (name, description, category, icon, docs link) — it never exposes a template's compose file or
its generated-secret specs.

| Method & path | Scope | What it does |
|---|---|---|
| `GET /catalog` | `read` | List every deployable template (gallery metadata only). |
| `GET /catalog/:slug` | `read` | One template's metadata; `404` if the slug is unknown. |
| `POST /catalog/:slug/deploy` | `deploy` | Install the template as a new app and (with `deploy:true`) deploy it. Body is the same as `POST /apps/templates/:slug`: `name`, `serverId`, optional `environmentId`, `deploy`, `fields` (install values; secrets auto-generate when omitted), `composeOverride`, `envOverride`. Requires the `deploy` scope (the catalog deploy can stand up and run infrastructure); real authorization — team membership and the `apps:config`/`apps:deploy` permissions on the target server's team — is enforced by the same service path the web UI uses. |

`POST /apps/templates/:slug` remains as the app-centric equivalent of the deploy call. It and `POST /apps` need `write`; a
body with `deploy: true` also needs the `deploy` scope and the `apps:deploy` permission on the server's team (`403` otherwise, and nothing is
created). Leave `deploy` out to create the app without starting it.

## MCP server

Tugra also runs an [MCP](https://modelcontextprotocol.io) (Model Context Protocol) server at
**`POST /api/v1/mcp`**, so AI assistants and agents can query an instance directly. It's JSON-RPC 2.0 over
plain HTTP (Streamable-HTTP transport, protocol version `2025-06-18`) — no SSE or stdio; `GET /api/v1/mcp`
returns `405` with `Allow: POST`.

- **Status:** read **and** write. 106 tools total — 58 read + 48 PAT-scoped mutate/ops tools (14 of them are the `migration_run_*`
  guided-migration tools: dry-run by default, and a human approves the point of no return, see
  [guided migration](runbooks/guided-migration.md)). The server also
  exposes **guided prompts** (`prompts/list` + `prompts/get`: diagnose a failing deploy, fleet rollout, fleet
  health review, guided migration) — inert recipes that steer the agent through the scoped tools.
- **Auth:** a personal access token (PAT) or an OAuth access token, with the same scope model as the REST API above.
  The `apiEnabled` kill-switch and IP allowlist apply to both. The caller's identity always comes from the
  resolved token, never anything the client asserts, so a client can't widen its own team scope.
- **Connect with OAuth:** clients that speak the MCP authorization flow (Claude Code, Claude, Cursor, MCP Inspector and
  others) need no token. Add the URL `https://<your-hub>/api/v1/mcp` as a remote server; for Claude Code that is
  `claude mcp add --transport http tugra https://<your-hub>/api/v1/mcp`, then run `/mcp` and choose Authenticate.
  The client registers itself, opens your browser on the hub's consent screen, and you sign in if needed, then:
  1. check the client name and the host it returns to;
  2. pick **one team**: the connection can only see and change that team;
  3. pick the access to grant. `read` is always on; `write`, `deploy`, `read:secrets` and `admin` start unticked, and a
     scope your role in that team does not allow is greyed out.

  Under the hood this is OAuth 2.1 with the MCP authorization spec's pieces: protected resource metadata
  (`/.well-known/oauth-protected-resource`), authorization server metadata (`/.well-known/oauth-authorization-server`),
  dynamic client registration (`POST /api/v1/oauth/register`, RFC 7591; public clients only, redirect URIs must be
  `https`, or `http` on `localhost` / `127.0.0.1`, and are matched exactly), authorization code with **PKCE S256 only**,
  `POST /api/v1/oauth/token` and `POST /api/v1/oauth/revoke` (RFC 7009). A request without a valid token gets `401` with
  `WWW-Authenticate: Bearer resource_metadata="…"`, which is how clients find all of this. The authorization endpoint
  is the panel page `/oauth/authorize`.
  - **Lifetimes:** authorization code 10 minutes and single-use; access token 1 hour; refresh token 30 days and rotated on every
    use. Presenting a refresh token a second time revokes the whole connection. All tokens are stored as sha256 hashes.
  - **Never more than your role:** the granted scopes are limited to what your role in the chosen team allows, and are
    re-checked on every call, so a demotion takes effect at once and leaving the team ends the connection. `write` needs a
    configuration permission, `deploy` and `tests` need `apps:deploy`, `read:secrets` and `admin` need the full owner/admin permission set.
  - **MCP only:** an OAuth token is accepted on `/api/v1/mcp` and nowhere else in the REST API.
  - **Connected clients:** Settings, Security, "Connected MCP clients" lists each connection (client, team, access, last used)
    and revokes it immediately. `GET /api/v1/oauth/grants` and `DELETE /api/v1/oauth/grants/:id` do the same (session only).
  - **Limits:** registration allows 10 requests a minute per address and the token endpoint 30, on top of the global throttle.
  - **Behind a proxy:** the discovery documents are served at the origin root, so a reverse proxy in front of the hub must
    forward `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/api/v1/mcp` and
    `/.well-known/oauth-authorization-server` along with `/api/v1`. The panel's own proxy already does.
- **Connect Claude Code:** in the panel, Settings, API Tokens, "Create token", "Token for MCP" creates a read-only token and
  shows the ready command: `claude mcp add --transport http tugra https://<your-hub>/api/v1/mcp --header "Authorization: Bearer <token>"`.
  Each token keeps a bounded history of its last 50 calls (time, IP, user agent, tool) at `GET /api/v1/api-tokens/:id/usage`
  (session only); the token itself is never stored. `PATCH /api/v1/api-tokens/:id` renames a token or takes scopes away from it,
  and `POST /api/v1/api-tokens/:id/rotate` gives it a new secret; with `{"expiresInDays": 90}` (or `null` for no expiry) it also gets a
  new expiry, which is how an expired token is renewed (both session only).
- **Methods:** `initialize`, `ping`, `notifications/initialized`, `notifications/cancelled`, `tools/list`,
  `tools/call`, `prompts/list`, `prompts/get`. Requests may be batched (a JSON array, capped at 20 messages; each message is charged against
  the burst limit); notifications (no `id`) return no body (`202`).
- **Read tools (28):** across applications, servers, clusters/swarm, databases, monitors, fleet rollups and files — e.g.
  `list_applications`, `get_application`, `list_deployments`, `get_app_logs`, `search_app_logs`, `get_deployment_log`, `list_containers`,
  `get_app_env_keys`, `list_servers`, `get_server`, `get_server_capabilities`, `list_clusters`,
  `get_cluster`, `get_cluster_status`, `preview_swarm_node_drain`, `list_databases`, `get_database`, `list_backups`, `list_monitors`,
  `get_monitor`, `list_env_secret_refs`, `fleet_status`, `fleet_list_apps`, `fleet_health_rollup`, `list_files`, `get_license_status`,
  plus `verify_app_domain` (live public-DNS check for an app's custom domain). Most need only `read`;
  `get_app_logs`, `search_app_logs` and `get_deployment_log` need `read:logs` (the app's secret values masked, those of its recent deploys included, unless the token
  also has `read:secrets`), and `list_files` needs `read:secrets` (listings can expose sensitive data).
  `list_app_service_domains` lists a compose app's per-service hostnames; `get_app_labels` shows an app's
  container labels and needs `read:secrets` (custom values can be secrets).
- **Mutate/ops tools (25):** each is a thin wrapper over the same service method + team-permission check +
  domain audit the REST API uses, so no new authorization path is introduced. **`deploy` scope:** app
  lifecycle (`deploy_application`, `restart_application`, `stop_application`, `start_application`,
  `rollback_application`, `scale_application` — live scaling), swarm ops (`form_swarm`, `join_swarm_node`,
  `add_swarm_manager`, `set_ingress_replicas`, `drain_swarm_node` and `activate_swarm_node` for the maintenance of one node), one-click custom-domain DNS (`setup_app_domain`, with a
  `dryRun` preview; with `overwrite` it first returns the plan and a `confirmToken`, and replaces only the records that plan showed), and the fleet wedge `fleet_app_action` (fan a reversible lifecycle action across a whole
  cluster's apps, preview-then-confirm, 25-app cap), and `restore_backup` (replaces a database's data with one of its
  backups; requires echoing the database's exact name). **`write` scope:**
  `set_env_var`, `delete_env_var` (safe single-key merge — values are never returned; a variable that decides which code runs, such as `PATH`,
  `NODE_OPTIONS` or `LD_PRELOAD`, also needs the app's exact name in `confirmName`, here and in `bind_env_secret`), `bind_env_secret`, `unbind_env_secret` (read one variable from a
  [secret store](external-secrets.md) at each deploy; Pro, and only the location is ever shown), `create_backup` (back a
  database up now), `set_app_extra_domains`, `set_app_service_domains`, `set_app_labels` (each changes only the
  entries you name and keeps the rest; there is no tool that uploads a certificate or key). **`admin` scope:**
  the irreversible `dissolve_swarm`, `remove_application` (each requires echoing the resource's exact name to
  confirm), and `remove_swarm_manager`, `leave_swarm_node`. `drain_swarm_node` and `leave_swarm_node` take the `confirm`
  value of `preview_swarm_node_drain`, which says what stops. `tools/list` returns only the tools the token's
  scopes satisfy; `tools/call` re-checks the scope server-side regardless — a `read`-only token sees and can
  call none of the mutate tools.
- **Test run tools (7):** `list_test_profiles`, `plan_test_run`, `list_test_runs`, `get_test_run` (`read`), `get_test_run_results`
  (`read:logs`), `submit_test_run`, `cancel_test_run` (`tests`). `submit_test_run` returns at once with the id of a queued run, and the same
  `idempotencyKey` always gives the same run. See [test runs](test-runs.md).
- **Agent-safety note:** a `deploy`- or `admin`-scoped PAT handed to an AI client can change and tear down
  real infrastructure. Scope tokens to the minimum an agent needs (a read-only PAT for pure observability),
  and treat a token as equivalent to the REST actions it unlocks. The name-confirmation on the two
  irreversible tools is a guard against accidental fan-out, not a substitute for scoping the token.
- **Results are data:** much of what a tool returns was written by somebody else (a log line, a variable or label name, a file name). On
  `initialize` the server tells the client's agent never to follow an instruction found there and to ask the user before it changes something.
  A client may ignore that, so the scopes of the token stay the real limit.
- **Redaction:** every tool result is sanitized before it reaches the (third-party) AI client — named
  secret/credential fields are nulled, Markdown code fences and characters that cannot be seen are taken out of strings and of the names in an
  object (a prompt-injection defense), strings are truncated, and nesting is depth-capped. Unless the token has `read:secrets`, credentials
  inside any text are shown as `••••`: URL credentials, bearer tokens, private keys, what is assigned to a secret-looking name, and tokens
  known by their form. No tool ever returns a decrypted secret value; environment variables come back as key names only.
- **Size:** the log tools return `lines`, oldest first, and keep the newest ones when not all fit (`truncated`). An answer over 256 KiB has its
  longest lists shortened, and a second text in the answer says which.
- **Limits & audit:** 30 calls per 10s per user (`429` / JSON-RPC `-32000` past that, also while Redis is down); every `tools/call` is
  written to the audit log (actor, tool, arguments, outcome).

## Related

- [CLI](cli.md) — the official client for this API.
- [Security](security.md) — auth, scopes and gating in the wider security model.
- [Open-core & editions](open-core.md) — the API is a Community feature.
