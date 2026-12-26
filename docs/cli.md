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
tugra test plan <profileId> --commit <sha> --digest sha256:<64 hex>                       # starts nothing
tugra test submit <profileId> --commit <sha> --digest sha256:<64 hex> --key web-<sha>-1 --wait
tugra test results <runId>
```

With `--wait` the exit code is `0` for a pass, `1` for a failed test and `2` when there is no verdict (stopped, timed out, or the
server was lost). Starting and cancelling need the `tests` scope.

## API & scopes

The CLI is a thin client over the [REST API](api.md); commands like `tugra apps deploy` need the matching
[scope](api.md#scopes) on your token.

## Typed API types

The package ships TypeScript types generated from the API's OpenAPI contract (via
[`openapi-typescript`](https://github.com/openapi-ts/openapi-typescript)) — `paths`, `operations`,
`components` and an `ApiError` alias — so you can type your own calls against the API. Regenerate them after
the contract changes with `pnpm --filter tugra-cli generate:api`; a test keeps the committed types
byte-in-sync with `apps/hub-api/openapi.json`.
