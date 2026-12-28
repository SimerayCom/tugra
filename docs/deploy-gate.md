# Before a deployment starts

By default a deployment starts as soon as its turn comes. *Configuration → Automation → Before a deployment starts* lets an app ask for more, in any combination:

- **Somebody approves it.** Anyone who may deploy the app can approve, for the exact commit on the screen. Who approved is in the audit log. After 7 days without an approval the deployment is stopped.
- **Its tests have passed.** Choose a [test profile](test-runs.md). A finished, passed run of that profile for the same commit is needed. Tugra looks for the run, it does not start one: start it from your CI, the API or the CLI. A failed run stops the deployment at once. When a commit was tested more than once, the newest run with a result counts; one that is still running is waited for.
- **Freeze hours.** Nothing new starts in them, once or every week. What waits starts when they end.

What was running keeps running while a new version waits, and also when it is stopped.

## When there is no test result

No run within the waiting time (60 minutes unless you change it), a run that broke or was cancelled, a run whose image was built from another commit, or a commit that could not be read: then *When there is no result* decides. *Do not deploy* is the default. *Deploy without it* never lets a **failed** run through.

## What is never held back

A rollback, an app that moves to another server, a preview, and whatever Tugra starts again after it stopped it itself, for example when a project moves.

## Deploy anyway

For an emergency. It needs the permission to deploy and to configure the app, and the audit log records who did it, for which commit and what was skipped.

## Good to know

- The commit that was tested or approved is the one that is built, also when the branch has moved on since. The app's settings and variables are those at the moment it starts.
- To learn the commit of a branch, Tugra asks the repository's host with the app's Git source or access token, or without a login for a public repository. With a deploy key alone it cannot ask, so the commit counts as unknown.
- When the image, repository, branch or compose file of the app is changed while a deployment waits, an approval that was already given no longer counts.
- A newer push replaces an older one that still waits, as it always does in the queue, also when the older one was approved. A newer deployment by hand replaces it when it starts.
- While a version waits, the app can be used, edited and moved as usual.
- An app whose deployments would have to wait cannot join a fleet rollout.
- When the app's server stays away for hours after the wait is over, the deployment is cancelled.
- The team is told, once, when a deployment waits for an approval and when one was stopped (*Deployment waits for approval* and *Deployment did not pass its gate* in the events of a channel).
- An older version of Tugra does not know these settings: after going back to one, what waits starts.

## API

| Call | What it does |
|---|---|
| `GET` / `PUT /apps/{id}/deploy-gate` | the settings, and what waits now |
| `POST /apps/{id}/deployments/{deploymentId}/approve` | approve; `{ "target": "…", "commit": "…" }` as you read them from the deployment in `GET …/deploy-gate` |
| `POST /apps/{id}/deployments/{deploymentId}/deploy-anyway` | start it without what it waits for |

A deployment that waits is `QUEUED`, with the reasons in `gate`. One that was stopped is `CANCELLED`.
