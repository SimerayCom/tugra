# Several hub copies

One hub is enough for most installs: when it restarts, your apps keep running and the agents connect again by themselves. If the panel,
webhooks, schedules and alerts must survive the loss of the server the hub runs on, you can run two or more copies of the hub.

This is off by default. Without `HUB_HA=1` nothing described here happens.

## How it works

- All copies use the same PostgreSQL database, the same Redis and the same `.env`.
- **One copy runs the hub.** It holds a lease in the database and renews it. Every schedule, queue, backup, deployment and agent connection
  belongs to that copy.
- **The other copies pass connections on.** Any copy can take a browser, an API call, a webhook or an agent. It hands the connection to the
  copy that runs the hub, with the client's address.
- **When the running copy stops, another one takes over.** After a clean stop this starts within about 6 seconds. When the server
  disappears, it starts once the lease has run out (30 seconds). The new copy then starts up like a restarted hub and picks up open work
  the same way. Until it is ready, every copy answers `503`.
- **No work is started twice.** A copy that cannot renew its lease stops sending commands and ends before another copy may take the lease.

The copies do not share the load. One copy does all the work, so a second copy does not make the hub faster.

## What you need

- **A database and a Redis that both servers reach.** They are not part of this feature. If they run on the server that fails, the other
  copy cannot take over. Use a managed service or a replicated setup. With an asynchronous database replica, a failover can lose the last
  renewals of the lease; use synchronous replication if you need the guarantee above during a database failover.
- **A private network between the servers.** The connection between the copies is authenticated with a key derived from
  `SECRETS_ENCRYPTION_KEY`, but not encrypted.
- **The same Tugra version on every copy.**
- **HTTPS and an address for the panel that can reach every copy**, for example a load balancer, or a DNS record you can change.

## Set it up

Start with an install that works. Then, on every server that runs a copy, use the same `.env` and add:

```sh
HUB_HA="1"
HUB_HA_ADDRESS="10.0.0.5:3009"   # this server's own private address
```

`DATABASE_URL` and `REDIS_URL` must name the shared services on every server. The address must reach port 3009 of the hub container, so
publish it on the private address only. A copy on a second server needs just the hub and, if you want the panel there too, the web
container:

```yaml
services:
  hub-api:
    image: "ghcr.io/simeraycom/tugra-hub:<the same version>"
    restart: unless-stopped
    env_file: .env
    environment:
      NODE_ENV: "production"
      HUB_PORT: "3000"
    ports:
      - "10.0.0.6:3000:3000"
      - "10.0.0.6:3009:3009"
```

The log says which copy is which: `this copy runs the hub now`, or `10.0.0.5:3009 runs the hub`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HUB_HA` | off | `1` turns the feature on. Set it on every copy: a hub without it does not ask for the lease and would run next to the others. |
| `HUB_HA_ADDRESS` | container host name and port | Where the other copies reach this one. The default works when the copies share a Docker network. |
| `HUB_HA_PORT` | `3009` | The port for connections between the copies. Keep it on the private network. |
| `HUB_HA_LEASE_SEC` | `30` | How long a copy that stopped answering keeps its turn (10 to 300). |
| `HUB_HA_AGENT_URLS` | none | Agent addresses of the copies, for example `wss://hub-a.example.com/agent,wss://hub-b.example.com/agent`. |

### Agents

Agents use the panel's address. If it always reaches a copy that is up, they need nothing else. Otherwise give each copy its own domain with
a public certificate and list them in `HUB_HA_AGENT_URLS`. Agents receive the list with the panel's address first and try the next one when
their connection is lost.

## Updates

The in-app update replaces the containers of one server only. With several copies:

1. Stop every copy that does not run the hub.
2. Update the one that runs it, as in [upgrade.md](upgrade.md).
3. Start the others with the same version.

## Limits

- An upload, a terminal session or a live log is cut when the running copy changes. Start it again.
- Files that a guided migration has staged on the hub stay on the server that received them. Finish a migration before you stop that copy.
- Backups of the hub itself still matter. A second copy uses the same database, so it does not protect against deleted data. See
  [disaster-recovery.md](disaster-recovery.md).
