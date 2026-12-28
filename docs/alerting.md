# Alerts: checks from several places, maintenance, acknowledging and escalation

## Planned maintenance

*Uptime → Maintenance* holds alerts back while you work on something. Choose monitors, servers or the whole team, once or every week.

- Checks keep running. An outage stays in the monitor's history, and its page says until when the alert waits.
- When the maintenance ends, everything whose alert waited is checked again within a minute. What is still down is announced then; what recovered in the meantime is not mentioned.
- An outage that was announced before the maintenance began gets its recovery message after it.
- A chosen server stands for its own offline alert, its metric monitors, the monitors of the apps on it and the [errors](errors.md#alerts) of these apps.
- Failed backups and deployments are not held back.
- A one-time maintenance lasts 31 days at most. A weekly one follows the clock of its time zone, also when the clocks change.
- When the hub cannot find out whether maintenance is planned, the alert is sent.

A maintenance notice on a status page can do the same for the monitors of that page (*Hold back alerts…*, on by default in the panel). Through the API it does so only with `silence: true`.

## Taking an outage

*I am on it* on a monitor that is down stops its reminders and its escalation until it is up again. The recovery is still announced. The panel and the audit log show who took it.

## Escalation

In a monitor's settings, *If nobody takes the outage* lists up to five more channels, each with the minutes after the first alert. Each is told once and hears of the recovery too. The time starts when the outage was announced, so after maintenance it starts at its end.

## Checks from several places

The hub checks a monitor from where it runs. When its own connection has a problem, everything looks down. In the settings of an HTTP or TCP monitor, *Also check from your servers* names up to eight servers of the team that look at the same address at the same time.

- It counts as down when **more than half of the places that could look** say so, the hub included. With one server and the hub, both have to agree.
- A server that is offline, or could not look for another reason, is **not known** and has no vote. The page of the monitor says why. When no server could look, the hub decides alone, as without servers.
- The number of retries and the alerts work as before. The result says how many places saw it, for example `timeout (down from 2 of 3 places)`.
- A server needs the permission *Checks from this server* (`probe`). It is off until you turn it on, on the page of the server. Its agent has to be of this version or newer.
- Only public addresses can be checked, with GET or HEAD and without request headers, login or body. The hub refuses private addresses and internal names. What a public name leads to is checked by the agent, after it has resolved the name and on every redirect. The agent also refuses the addresses its own server is known by, because from there they lead past the firewall. An app that is reached at such an address cannot be checked by its own server; one behind a proxy or a load balancer can.
- The agent answers with the status and the time, never with anything of the page.

What the servers see counts at the next check. Only when the hub itself sees a problem does it wait for their answers first.

Members whose access is limited to some projects are not shown the servers and cannot choose them.

A server that moves to another team no longer checks the monitors of the old one.

## Several status pages

A team can have up to 20 status pages, each with its own address, monitors, notices and subscribers. The API addresses of the time when a team had one page (`/teams/{id}/status-page`) mean the oldest page.

## API

| Call | What it does |
|---|---|
| `GET` / `POST /maintenance-windows`, `DELETE /maintenance-windows/{id}` | plan maintenance; deleting one that is on ends it |
| `POST /monitors/{id}/acknowledge`, `POST /monitors/{id}/unacknowledge` | take an outage, give it back |
| `escalation: [{ channelId, afterMin }]` in `POST` / `PUT /monitors` | who is told later |
| `probeServerIds: ["…"]` in `POST` / `PUT /monitors` | servers it is also checked from; `[]` takes them off. `points` of a monitor is what each saw last |
| `/teams/{id}/status-pages`, `/teams/{id}/status-pages/{pageId}` | the status pages of a team |

All of them need the *monitors* permission. Members whose access is limited to some projects cannot plan maintenance, because it names monitors and servers of the whole team.
