# Alerts: maintenance, acknowledging and escalation

## Planned maintenance

*Uptime → Maintenance* holds alerts back while you work on something. Choose monitors, servers or the whole team, once or every week.

- Checks keep running. An outage stays in the monitor's history, and its page says until when the alert waits.
- When the maintenance ends, everything whose alert waited is checked again within a minute. What is still down is announced then; what recovered in the meantime is not mentioned.
- An outage that was announced before the maintenance began gets its recovery message after it.
- A chosen server stands for its own offline alert, its metric monitors and the monitors of the apps on it.
- Failed backups and deployments are not held back.
- A one-time maintenance lasts 31 days at most. A weekly one follows the clock of its time zone, also when the clocks change.
- When the hub cannot find out whether maintenance is planned, the alert is sent.

A maintenance notice on a status page can do the same for the monitors of that page (*Hold back alerts…*, on by default in the panel). Through the API it does so only with `silence: true`.

## Taking an outage

*I am on it* on a monitor that is down stops its reminders and its escalation until it is up again. The recovery is still announced. The panel and the audit log show who took it.

## Escalation

In a monitor's settings, *If nobody takes the outage* lists up to five more channels, each with the minutes after the first alert. Each is told once and hears of the recovery too. The time starts when the outage was announced, so after maintenance it starts at its end.

## Several status pages

A team can have up to 20 status pages, each with its own address, monitors, notices and subscribers. The API addresses of the time when a team had one page (`/teams/{id}/status-page`) mean the oldest page.

## API

| Call | What it does |
|---|---|
| `GET` / `POST /maintenance-windows`, `DELETE /maintenance-windows/{id}` | plan maintenance; deleting one that is on ends it |
| `POST /monitors/{id}/acknowledge`, `POST /monitors/{id}/unacknowledge` | take an outage, give it back |
| `escalation: [{ channelId, afterMin }]` in `POST` / `PUT /monitors` | who is told later |
| `/teams/{id}/status-pages`, `/teams/{id}/status-pages/{pageId}` | the status pages of a team |

All of them need the *monitors* permission. Members whose access is limited to some projects cannot plan maintenance, because it names monitors and servers of the whole team.
