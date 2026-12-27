# Test runs

Tugra can run a project's tests in throwaway containers on a server you choose, and keep the queue, the limits and the
result. The panel, the REST API, the CLI and the MCP server all use the same service, permissions and audit log.

It is **off by default**. The instance owner turns it on under *Settings*.

## Set it up

1. Turn on *Test runs* in the instance settings.
2. Grant the `tests` capability to a server (server page, *Capabilities*). Its agent must be recent enough to know the
   test operations; an older agent is reported as `agent_outdated` and is never sent one.
3. Open the server to test runs and say how much of it they may take together: CPU, memory and how many runs at once
   (`PUT /api/v1/test-workers/{serverId}`, `admin` scope). It is then a server for tests only, see below.
4. Create a **profile**: an image repository, the command, and the CPU, memory, scratch space, process and time limits
   (`POST /api/v1/test-profiles`, `deploy` scope). Set `arch` to `amd64` or `arm64` when the image is built for one processor
   only. Workers run Linux containers; `os` is there for later kinds of worker.

A profile is a setting, not code: adding a project needs no Tugra update.

A run picks a profile, an image digest and a commit. It cannot change the command or a limit, so a coding agent with only
the `tests` scope can start what a person set up, and cannot start anything else.
Like every token it can also read what `read` allows, which does not include secrets or logs.

## A server for tests only

A server opened to test runs is for tests only unless you say otherwise. It is refused (`409`) while it holds an app, a database, a
swarm node or any other running container, and while it takes tests no app or database can be created, cloned or moved there. If
something gets there another way, new runs wait with `hosts_apps` until it is gone. Tugra's own agent and proxy do not count.

To run tests beside apps anyway, send `besideApps: true` when you open the server. The limits of the worker and of each run still
hold, but disk and network of the server are shared. Leaving the field out means `false`, so an old script never opens such a server by accident.

## Start a run

```bash
tugra test submit <profileId> --commit <full sha> --digest sha256:<digest> --key web-<sha>-1 --wait
```

The exit code is 0 for passed, 1 for failed and 2 when there is no verdict (error, timeout, cancelled). `POST /api/v1/test-runs`
and the MCP tool `submit_test_run` do the same and return at once with the run's id.

- **The same key is the same run.** Sending a submission again returns the run it created; the same key with other inputs is refused (`409`).
- **The image must already be on the server.** A run never pulls.
- If the image has an `org.opencontainers.image.revision` label, it must name the commit of the run, or the run is refused.
  Without the label the run says that the commit was not confirmed by the image.

## Split a run into parts

A long Jest suite can run in up to 16 parts, each a container of its own on whatever server has room. Whoever starts the run changes
nothing: how many parts there are is a setting of the profile (*Test runs*, *Profiles*, or `shards` in `PUT /api/v1/test-profiles/{id}`), and
the run keeps one id, one key and one verdict.

The image has to bring the split runner, a single file that needs only Node. Build it from the Tugra repository with
`pnpm --filter @tugra/test-select build`, copy `packages/test-select/dist/shard.js` into the image, and start Jest through it:

```json
["node", "/opt/shard.js", "--", "npx", "jest"]
```

The command must start Jest itself, not a shell or a package script, and may have at most 63 words and 8,000 bytes. With `shards` at 1 the
runner starts the command as it stands, so the same image and command serve both ways. Paths are counted from the folder the command starts in.

- **How it is cut.** Every part lists the test files and works out the same split: the files that took longest when a split run of this
  profile last passed are dealt out first, each to the part with the least so far. The first time all files count the same.
- **When it passes.** Only when every part passed and the parts together ran every test file exactly once. A part that ends well without
  saying what it ran gives `ERROR` with `shard_unreported`; parts that do not add up give `shard_mismatch`. An image without the runner
  therefore never passes by running everything several times.
- **When a part fails.** The others go on, so that you see every failure. A part whose server or container was lost is started again,
  a few times at most; the parts that are done are not.
- **What it takes.** Each part takes the CPU, memory and time limits of the profile for itself, and waits in the queue like any run. The
  image must be on every server a part can go to. With one server that takes one run at a time the parts run one after another, and
  nothing is gained.
- **How much it can report.** The list of files is read from the end of the output, which holds 1,000 lines and 60 KB. When a part has
  more files than that, use more parts.

The run's page shows where each part is; its output holds the end of what the parts that did not pass printed.

## What a test can reach

The container has no network, no root user, no added privileges, no volumes, no variables of your apps and no Docker
socket. Its file system is read-only except `/tmp`, which lives in memory and counts towards the memory limit; a test can
build a program there and run it. Tests that need a database or a network are not supported yet.

## Why a run waits

| Reason | Meaning |
| --- | --- |
| `no_worker` | No server of this team is open to test runs. |
| `wrong_platform` | No open server has the system or processor the profile asks for. |
| `too_large` | The profile asks for more than any open server may give. |
| `no_room` | Other runs hold the room; it starts when one ends. |
| `waiting_turn` | An older run has waited long for every server this one could go to, so it is not overtaken there. |
| `server_busy` | The server has too little free memory or disk now, or has not reported lately. |
| `offline`, `agent_outdated`, `not_granted` | The server's agent is away, too old, or was not granted `tests`. |
| `hosts_apps` | The server is for tests only, and something else runs on it now. |
| `quarantined` | A former run was not proven to be cleaned up there. |
| `engine_off` | Test runs were turned off. What was running is still finished and cleaned up. |

Interactive profiles go first, then gates, then background ones.

What a run waited for, and for how long, stays with the run after it started (`waits`).

## Results and cleanup

The result (`PASSED`, `FAILED`, `TIMED_OUT`, `CANCELLED`, or `ERROR` when the test gave none) is separate from the cleanup.
After every run the server is asked what is left of it, and its room is given back only when the answer is *nothing*. When
that cannot be shown after three tries the server takes no new run until it can; Tugra keeps asking.

The server's agent stops a test at its time limit by itself, so a test does not outlive its limit while the hub is away.
A hub restart does not end a run: the hub finds it again. While a server cannot be reached, a run that ended there stays open and
keeps its room, because nobody can say yet that nothing is left; removing the server from Tugra closes it.

A server cannot move to another team, and its `tests` capability cannot be taken away (`409`), while a test run holds room on it.
Turn test runs off so that no new one starts, cancel what runs or wait for it, then do it.

Tugra keeps the last 60 KB of the output for 30 days, as plain text: colours and other terminal control sequences are taken out, and
credentials it recognises are masked. The MCP tool `get_test_run_results` hands over the last 8,000 characters. CPU and memory use are samples taken
while the test runs, so short peaks can be missing.
