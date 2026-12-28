# CLI

`tugra-cli` is the official command-line client (`tugra`) for the Tugra REST API. It's a small,
MIT-licensed client you can use from your terminal or CI.

## Quick start

> `tugra-cli` is published to npm (`npm i -g tugra-cli`). To run it from a checkout instead, build it with
> `pnpm --filter tugra-cli build` and use `node packages/cli/dist/index.js` in place of the `tugra` command.

```bash
npm i -g tugra-cli
tugra login --hub https://tugra.example.com   # paste a PAT from Settings → API tokens
tugra servers ls
```

Add `--json` to any command for scriptable output.

## Full reference

The complete command list, configuration and token-security notes live in the package README:
**[packages/cli/README.md](../packages/cli/README.md)**.

## Deploy from CI

`tugra apps deploy <appId> --wait` starts a deploy and follows it, so the CI step fails when the deploy does. The exit code is `0`
when the new version is live, `1` when the deploy failed and `2` when it was cancelled or its end is not known (the wait ran out, or
the hub stayed unreachable). A failed deploy prints its cause, the log lines that show it, with secret values hidden, and what is
running now. The wait ends after 60 minutes (`--timeout <minutes>` changes it); the deploy itself goes on.

The token needs the `deploy` and `read:logs` scopes. Keep it in the CI's secret store as `TUGRA_TOKEN`; `tugra login` reads it from
there. If the app also deploys on every push, switch that off, or each push deploys twice.

GitHub Actions:

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - run: npm i -g tugra-cli
      - run: tugra login --hub https://tugra.example.com && tugra apps deploy <appId> --wait
        env:
          TUGRA_TOKEN: ${{ secrets.TUGRA_TOKEN }}
```

GitLab CI (`TUGRA_TOKEN` is a masked CI/CD variable):

```yaml
deploy:
  image: node:22
  script:
    - npm i -g tugra-cli
    - tugra login --hub https://tugra.example.com
    - tugra apps deploy <appId> --wait
```

## Many servers and apps at once

`tugra fleet` works on several servers or apps with one command. Servers and apps are named by id or by name.

```bash
tugra fleet status                                  # servers, apps, agents, OS updates and what runs now
tugra fleet apps --server web-1 --status failed     # also: --cluster, --tag, --team, --search
tugra fleet versions --outdated                     # old agents, pending OS updates, servers that need a reboot
tugra fleet scan --all --wait                       # look what runs on every server
tugra fleet check --all --wait                      # ask every server for its pending OS updates
tugra fleet cleanup web-1 web-2                     # shows what goes from each server, then asks
tugra fleet patch --all --wait                      # OS updates; apps keep running
tugra fleet reboot --needed                         # those not rebooted since their last check, one after another
tugra fleet restart --tag shop                      # running apps, one after another
tugra fleet rollout start --tag shop --wait         # deploy them again in waves
```

**Which ones.** A command that acts never takes everything by itself: name the servers or apps, use a filter (apps), or pass `--all`.
An option with an empty value is refused, so a variable that was never set does not widen the choice. `--all` leaves out servers that are
offline or not yours to operate, and names them.

A server that is protected from fleet-wide operations is left out too, except by `scan`, which changes nothing. `cleanup` and `reboot` take
it when it is the only one you name; `check` and `patch` always leave it to its own page. `restart` and `rollout` leave out the apps on it
unless you name the app or give the server with `--server`.

**What happens first.** `cleanup`, `patch`, `reboot`, `restart` and `rollout start`, `resume`, `cancel` and `rollback` print what they are
about to do and wait for a typed `yes`. `--yes` goes on without asking. Without a terminal and without `--yes` they refuse and change nothing.

| Command | What it does | Scope |
|---|---|---|
| `fleet status`, `apps`, `versions`, `jobs`, `job <id>` | Read only | `read` |
| `fleet scan` | Lists containers, sites and services of a server in the panel; changes nothing on it | `deploy` |
| `fleet check` | Asks for pending OS updates; installs nothing | `deploy` |
| `fleet cleanup` | Removes unused image layers (never the images an app keeps to go back to), old build cache, old system journal and, where the server is set to it, the unused volumes it lists by name. A volume that is used again by then stays. `--dry-run` only shows it | `deploy` |
| `fleet patch` | Installs OS updates, without the container engine. `--engine` includes it: Docker and every app on the server restart, one server first, then small groups, and the first problem stops it. Never reboots | `deploy` |
| `fleet reboot` | Reboots one server at a time and checks that its containers and domains are back before the next. The server of the panel goes last | `deploy` |
| `fleet restart` | Restarts one running app at a time; the first failure ends the round | `deploy` |
| `fleet rollout plan` | Shows the waves and which apps cannot join; starts nothing | `write` |
| `fleet rollout start` | Deploys the apps in waves, each after the one before is healthy | `deploy` and `write` |
| `fleet rollout list`, `status <id>` | Read only | `read` |
| `fleet rollout halt`, `resume`, `cancel`, `rollback <id>` | Stops at once, goes on, ends it, or takes the apps back to the version before | `deploy` |

Your role in the team counts too: `scan`, `check`, `cleanup`, `patch` and `reboot` need the permission to operate servers, `restart` and `rollout` the
permission to deploy apps. A token that lacks a scope gets an error that names it.

`fleet status` names a part it could not read in its output (`unavailable` with `--json`) and still ends with 0; only when it can read neither servers
nor apps does it fail.

**Following and stopping.** Scans, checks, cleanups, OS updates and rollouts run in the hub and go on when the terminal is closed. `--wait`
follows them. `tugra fleet rollout list` and `status <id> --wait` find a rollout again. For the others, `tugra fleet jobs` lists your latest 20
and `tugra fleet job <id> --wait` follows one, for a week and only for the person who started it. A cleanup is one job per server.

- A rollout stops with `tugra fleet rollout halt <id>`: deploys that run end by themselves and no other starts.
- `reboot` and `restart` are driven by your terminal. Ctrl+C sees the current one through and starts no other; a second Ctrl+C leaves at once.
- A scan, check, cleanup or OS update cannot be stopped once it started.

**Exit codes.** `0`: everything asked for is done. `1`: something failed, could not be read, was skipped by
the hub or stopped early; a rollout that is halted, also by a person, is a `1`. `2`: the end is not known (the wait ran out, the hub stayed
away), Ctrl+C ended a `reboot` or `restart` round, or the rollout was cancelled. Without `--wait`, `0` means that it was started. The wait ends
after 60 minutes, for a rollout after 180 (`--timeout <minutes>` changes it). With `--json` only the result is printed to the standard
output; the plan and notes go to the error output.

## Domains and certificates

```bash
tugra apps extra-domains add <appId> shop.example.org      # also: ls, rm
tugra apps service-domains set <appId> api api.example.com 3000   # compose apps; also: ls, rm <hostname>
tugra apps cert upload <appId> --cert fullchain.pem --key privkey.pem   # also: show, rm
```

`add`, `set` and `rm` keep every other entry. The certificate and key are read from files and the key is never
printed. `cert rm` asks you to type the app name (or pass `--yes`) and needs the `admin` scope.

## Migrating from Coolify / Dokploy

Step by step in the panel: [Move from Coolify](move-from-coolify.md), [Move from Dokploy](move-from-dokploy.md).

(CapRover and Portainer imports run from the web wizard, MCP or the REST API: see [Move from CapRover](move-from-caprover.md) and [Move from Portainer](move-from-portainer.md).)

Two groups under `tugra import` cover a migration (procedure:
[guided migration runbook](runbooks/guided-migration.md), [Coolify migration](coolify-migration.md)):

- `tugra import cutover <opId> <action>` and `tugra import volumes`, `tugra import git-links`, `tugra objects ...`:
  the individual pieces (SSL/DNS cutover, streamed volume copies, git links, object migration).
- `tugra import run <subcommand>`: the **guided migration run**, one resumable flow over all of them.

```bash
# rehearse: projects every step, writes nothing outside the run's own rows
tugra import run create --dry-run --session <sessionId> --server <targetServerId> --plan-hash <planHash> --acme-email ops@example.com
tugra import run status <runId>           # steps, gate checks with evidence kinds, what it waits for, the approval to review
tugra import run start <dryRunId>         # promotes the dry run into a NEW real run and prints it
tugra import run watch <runId> --until-waiting
tugra import run command <runId> DATA_SEED                  # the source-host command (live token, shown once)
tugra import run command <runId> DATA_SEED --kind inventory   # name the script (migrator | host-loop | inventory); default: what the step waits for
tugra import run approve <runId> FREEZE --hash <inputHash> --confirm <typed name>   # `status` prints this line for you
tugra import run abort <runId> --confirm <runId>            # before the point of no return only; deletes nothing
tugra import run report <runId> --format md

# a fleet: one run over several source hosts (see "Fleet runs" in the guided runbook)
tugra import run create --dry-run --session <sessionId> --server <defaultTargetServerId> --plan-hash <planHash> \
  --map <sourceServerUuidA>=<tugraServerId1> --map <sourceServerUuidB>=<tugraServerId2> --campaign wave-1 \
  --source-runner coolify-host-loop --large-db-mode stream-logical --minio-policy hold
tugra import run list --campaign wave-1
tugra import run image-pin <runId> --image repo/app:latest --digest sha256:<64 hex>   # the digest the SOURCE runs (attested by you)
tugra import run worker-mark <runId> --item app:<server>:<ref> --role job-runner      # held until after the cutover; `none` removes it
```

Sub-commands: `list`, `create`, `status`, `events`, `watch`, `start`, `approve`, `retry`, `skip`, `evidence`, `attach`,
`command`, `inputs`, `pause`, `resume`, `abort`, `cleanup`, `reverse`, `decommission`, `source-session`, `report`,
`safety-hints`, `image-pin`, `worker-mark`. Notes:

- Fleet options of `create`: `--map <source=target>` (repeat for each source host; every source host must be listed once a
  map is given) or `--server-map-file`, `--campaign`, `--source-runner coolify-host-loop` with `--host-loop-key-dir`,
  `--host-loop-parallel`, `--host-loop-connect-timeout`, `--host-loop-retries`, `--deploy-waves earlyBuild`,
  `--deploy-concurrency`, `--large-db-mode`, and the owner policies `--minio-policy`,
  `--worker-policy`, `--unlisted-db-policy`, `--orphan-volume-policy` (also on `inputs`). Nothing answered, nothing sent:
  the hub's fail-closed defaults apply.
- On a multi-server run `status` prints every target server, the placement, the source version with its verdict and the
  exact typed confirmation (every target server, sorted, joined with a comma and a space).
- `create` and `command` need a token with `deploy` **and** `read:secrets`; `cleanup`, `reverse` and `decommission`
  need `admin` (see [scopes](api.md#scopes)).
- Secrets never travel as flags: `source-session` reads the source API token from `$TUGRA_SOURCE_TOKEN`; object-store
  keys stay in the object migration (`tugra objects create`), which you `attach` by id.
- `approve` requires the `--hash` that `status` showed you, so an approval is only ever for what you reviewed.
  `abort`, `cleanup` and `reverse` require `--confirm <runId>`; `reverse` also `--acknowledge-data-loss`.

## Test runs

`tugra test` starts and follows [test runs](test-runs.md) on your own servers. The hub owner turns them on first.

```bash
tugra test profiles
tugra test workers                                                                        # which servers take runs, and why one takes none
tugra test plan <profileId> --commit <sha> --digest sha256:<64 hex>                       # starts nothing
tugra test submit <profileId> --commit <sha> --digest sha256:<64 hex> --key web-<sha>-1 --wait
tugra test watch <runId>                                                                  # follow one that was already submitted
tugra test results <runId>
tugra test list --state active                                                            # also: --profile, --team, --limit, --cursor
tugra test cancel <runId>
```

With `--wait`, and for `watch`, the exit code is `0` for a pass, `1` for a failed test and `2` when there is no verdict: the run was
stopped, timed out or was refused, the server was lost, or the wait ended first. A hub that restarts meanwhile does not end the wait.
There is no time limit unless you set one with `--timeout <minutes>`.

A run always runs the whole command of its profile; it cannot be told to run only some of the tests.

`submit` and `cancel` need the `tests` scope, `results` needs `read:logs`, and the others need `read`.

## API & scopes

The CLI is a thin client over the [REST API](api.md); commands like `tugra apps deploy` need the matching
[scope](api.md#scopes) on your token. When it is missing, the error names it: create a token that has it in the panel
(Settings → API tokens) and run `tugra login` again.

## Typed API types

The package ships TypeScript types generated from the API's OpenAPI contract (via
[`openapi-typescript`](https://github.com/openapi-ts/openapi-typescript)) — `paths`, `operations`,
`components` and an `ApiError` alias — so you can type your own calls against the API. Regenerate them after
the contract changes with `pnpm --filter tugra-cli generate:api`; a test keeps the committed types
byte-in-sync with `apps/hub-api/openapi.json`.
