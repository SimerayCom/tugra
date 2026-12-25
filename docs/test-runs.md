# Test runs

Tugra can run a project's tests in throwaway containers on a server you choose, and keep the queue, the limits and the
result. The panel, the REST API, the CLI and the MCP server all use the same service, permissions and audit log.

It is **off by default**. The instance owner turns it on under *Settings*.

## Set it up

1. Turn on *Test runs* in the instance settings.
2. Grant the `tests` capability to a server (server page, *Capabilities*). Its agent must be recent enough to know the
   test operations; an older agent is reported as `agent_outdated` and is never sent one.
3. Open the server to test runs and say how much of it they may take together: CPU, memory and how many runs at once
   (`PUT /api/v1/test-workers/{serverId}`, `admin` scope).
4. Create a **profile**: an image repository, the command, and the CPU, memory, scratch space, process and time limits
   (`POST /api/v1/test-profiles`, `deploy` scope).

A run picks a profile, an image digest and a commit. It cannot change the command or a limit, so a coding agent with only
the `tests` scope can start what a person set up and nothing else.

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

## What a test can reach

The container has no network, no root user, no added privileges, no volumes, no variables of your apps and no Docker
socket. Its file system is read-only except `/tmp`, which lives in memory and counts towards the memory limit. Tests that
need a database or a network are not supported yet.

## Why a run waits

| Reason | Meaning |
| --- | --- |
| `no_worker` | No server of this team is open to test runs. |
| `too_large` | The profile asks for more than any open server may give. |
| `no_room` | Other runs hold the room; it starts when one ends. |
| `waiting_turn` | An older run of the team has waited long enough that later ones do not overtake it. |
| `server_busy` | The server has too little free memory or disk now, or has not reported lately. |
| `offline`, `agent_outdated`, `not_granted` | The server's agent is away, too old, or was not granted `tests`. |
| `quarantined` | A former run was not proven to be cleaned up there. |
| `engine_off` | Test runs were turned off. What was running is still finished and cleaned up. |

Interactive profiles go first, then gates, then background ones.

## Results and cleanup

The result (`PASSED`, `FAILED`, `TIMED_OUT`, `CANCELLED`, or `ERROR` when the test gave none) is separate from the cleanup.
After every run the server is asked what is left of it, and its room is given back only when the answer is *nothing*. When
that cannot be shown after three tries the server takes no new run until it can; Tugra keeps asking.

The server's agent stops a test at its time limit by itself, so a test does not outlive its limit while the hub is away.
A hub restart does not end a run: the hub finds it again.

Tugra keeps the last 60 KB of the output, with credentials it recognises masked, for 30 days. CPU and memory use are samples taken
while the test runs, so short peaks can be missing.
