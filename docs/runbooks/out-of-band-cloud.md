# Out-of-band cloud access (power, rescue, console)

When a server is dead (the operating system hangs, the agent is offline, SSH is gone) the Tugra agent cannot help. For a
server that runs on a cloud VM, Tugra can still act **through the cloud provider's API** with the team's stored
credential: power it on or off, hard-reset it, arm the provider's rescue system and open the provider's console.

This works for **Hetzner Cloud** (everything below) and for **Contabo** (power, snapshots, firewalls and
upgrade offers; no rescue or console; ordering a server there is [described below](#ordering-a-server-at-contabo)). DigitalOcean and Vultr credentials still provision servers only.

## What you get

| Action | What the provider does | Typed server name |
|---|---|---|
| Power on | Starts the server. | no |
| Shut down | Graceful: asks the operating system to stop (ACPI). | yes |
| Hard reboot | Cuts power and starts again (the provider's `reset`). Unsaved data can be lost. | yes |
| Power off | Cuts power, like pulling the cord. Unsaved data can be lost. | yes |
| Enable rescue | Boots a minimal rescue system on the **next** boot. Returns a one-time root password. The rescue turns itself off after that boot or after 60 minutes. It does not reboot the server. | no |
| Disable rescue | The server boots from its own disk again. | no |
| Open console | The provider's VNC-over-websocket console: a one-minute address plus a VNC password. | no |

The rescue password and the console address and password are shown **once**. Tugra never stores them, never writes them
to the audit log or any log, and cannot show them again. If you lose one, enable rescue again or request a new console.

Where: the **Out-of-band access** card on the server's Maintenance tab (only shown when a cloud link exists, or to
people who can manage the server so they can create it). From a terminal: `tugra servers oob-status | oob-power |
oob-rescue | oob-console | oob-link | oob-unlink` (see the [CLI reference](../../packages/cli/README.md)). From an AI
agent through MCP: `get_server_oob`, `server_power`, `disable_server_rescue`. MCP deliberately has no rescue-enable or
console tool, because their one-time secrets must not enter a model's context.

## Who may do it

- Team permission **`servers:ops`** for every action; **`servers:manage`** to link or unlink.
- API token scope **`deploy`** for every acting route; **`deploy` + `read:secrets`** for the two routes that return a
  secret (enable rescue, console). Any member of the team can read the link; only members with `servers:ops` also get the
  live provider state (power, rescue), so a viewer cannot spend the project's API rate limit.
- The two secret routes ignore an `Idempotency-Key` header: their response is never stored for replay.
- Every action is **audited before** the provider is called (`server.oob.power.<action>`, `server.oob.rescue.enable`,
  `server.oob.console`, ...) and a failed call adds a `.failed` entry. Link changes are audited as `server.oob.link` and
  `server.oob.unlink`.
- Shut down, hard reboot and power off need the server's exact name typed (web) or `confirmName` (API, MCP); the CLI asks
  for it, or takes `--yes`.

## How a server gets linked

A link is three things on the server: provider, the provider's server id and the cloud credential used.

- **Provisioned by Tugra** (Servers, New, Hetzner): linked automatically at provision time. Deleting such a server can
  also destroy the VM (opt-in checkbox), as before. A server ordered at Contabo is linked the same way, but Tugra cannot
  end its contract: deleting it in Tugra leaves it running, and billed, at Contabo.
- **An existing server**: open its Out-of-band card, choose **Link to a cloud server**, pick the team's credential, then
  the cloud server it runs on. Tugra reads that cloud server first and compares its public IPv4 with the server's. If
  they match, linking is one click. If they do not match, or this server's IP is not known yet (for example behind a
  floating IP), you must type the cloud server's name to confirm it is the same machine, because a wrong link would power
  off the wrong machine. Equivalent CLI: `tugra servers oob-link <id> --credential <credentialId>` lists the candidates,
  add `--cloud-server <id>` to link.
- A hand link is marked `providerManualLink`: **Tugra never destroys a VM it did not create**, so deleting the server in
  Tugra leaves the cloud VM alone. Remove a hand link with **Unlink** (`oob-unlink`). A link made at provision time cannot
  be removed.
- If the credential is later deleted, the server keeps its provider id but loses the credential: the card says so and
  offers the link again. For a server Tugra provisioned only its own cloud server can be re-attached (to a new
  credential) and it stays Tugra-owned. A server still being provisioned cannot be linked by hand, except one
  ordered at Contabo whose number never reached Tugra.

## The cloud API token

The token is the team's `CloudCredential`, encrypted at rest. It needs **Read & Write** on the Hetzner project. It is
decrypted for one call and dropped; it never appears in a log, an error message or an audit entry. The hub talks to
`https://api.hetzner.cloud/v1` over plain HTTPS (no SDK). Endpoints used, from Hetzner's official API reference:
`GET /servers`, `GET /servers/{id}`, and `POST /servers/{id}/actions/` `poweron`, `poweroff`, `reset`, `shutdown`,
`enable_rescue` (body `{"type":"linux64"}`), `disable_rescue`, `request_console`. Tugra's "hard reboot" is Hetzner's
`reset`; Hetzner's own `reboot` is a soft ACPI reboot and is not used.

## Contabo

Contabo signs in with four values instead of one token: client id, client secret, API user and API password, shown in its
control panel under Account, Security, API. Add them under **Cloud providers**; they are encrypted together. For a call the
hub trades them at `https://auth.contabo.com` for a short-lived access token, which it keeps in memory only.

Endpoints used on `https://api.contabo.com/v1`: `GET /compute/instances`, `GET /compute/instances/{id}` and
`POST /compute/instances/{id}/actions/` `start`, `stop`, `restart`, `shutdown`; `GET` and `POST` on
`/compute/instances/{id}/snapshots`, `GET`, `DELETE` and `POST .../rollback` on one snapshot; `GET /firewalls`,
`GET /firewalls/{id}`, and `POST` and `DELETE` on `/firewalls/{id}/instances/{instanceId}`; and
`GET /compute/instances/{id}/products/available` for the upgrade offers. Contabo confirms that it took an order, not that it
was carried out: read the state again after a moment. Rolling back also deletes every newer snapshot. A firewall's rules are
created and edited in Contabo's control panel. Tugra never upgrades or cancels a server at Contabo, because each
changes a paid contract, and it orders one only as described next. Rescue and console are not offered: use Contabo's own control panel for them.

### Ordering a server at Contabo

Under **Servers**, **New**, **Provision from cloud**, pick a Contabo credential. The page shows each plan with its monthly
price, the date and source of that price and the length of the contract (one month, which goes on until you cancel it in
Contabo's control panel). Nothing is ordered until you tick that you order the server at that price.

- Contabo's API does not say what an order costs before it is placed. The price is the listed one for the European Union,
  VAT included; the tax of your country can change it and a one-time setup fee can come on top. Only plans and locations
  with a listed price are offered.
- Over the API: `GET /servers/provision/offer?provider=contabo` returns the plans and prices, and
  `POST /servers/provision` needs an `order` that repeats the price, currency and contract length. A price that no longer
  matches is refused with a 409. The agreed price is kept in the audit log.
- An order is sent once. If Contabo gives no clear answer, the server stays in Tugra as pending and you are told to look in
  Contabo's control panel before you order again. A second order with the same name within ten minutes is refused.
- The server connects by itself on its first boot. The enrollment code lasts one hour: if Contabo takes longer, run the
  install command from the server's page on the machine.
- Endpoints used: `GET /compute/images` and `POST /compute/instances`.

## Errors you may see

| Message (code) | Meaning |
|---|---|
| `... rejected the stored API token` (424, `oob_credential_rejected`) | The token was revoked or lacks write access. Update it under Cloud providers. It is a 424 on purpose, never a 401 or 403, so it cannot be mistaken for a Tugra sign-in problem. |
| `another action is already running ...` (409, `oob_locked`) | The provider has the server locked by a running action. Wait a moment. |
| `the server no longer exists at ...` (409, `oob_provider_server_missing`) | The link is stale (VM deleted, or another project). Link it again. |
| `... is rate limiting requests` (429) | Hetzner allows 3600 requests per hour per project. |
| `... did not answer in time` (504, `oob_provider_timeout`) | The request timed out. For an action the provider may still have carried it out: check the server's state before trying again. |
| `does not offer ... through its API` (400, `oob_not_offered`) | The provider has no such operation here: rescue and console at Contabo, snapshots, firewalls and upgrade offers at Hetzner. |
| `not linked` (409, `oob_not_linked`) | Link the server first. |
| `confirmation name does not match` (400) | The typed name is not the server's exact name. |

## Limits

- Hetzner **dedicated** servers (Robot) are not covered: that API and its console flow are different.
- The console is a websocket address plus a VNC password for a VNC-over-websocket client, valid for about a minute. A
  built-in browser console is not part of this slice; the card links to the provider's own console as a fallback.
- Rescue turns itself off after one boot or 60 minutes, and the rescue password is only valid for that rescue session.
