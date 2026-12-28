# Before a deployment starts

By default a deployment starts as soon as its turn comes. *Configuration → Automation → Before a deployment starts* lets an app ask for more, in any combination:

- **Somebody approves it.** Anyone who may deploy the app can approve, for the exact commit on the screen. Who approved is in the audit log. After 7 days without an approval the deployment is stopped.
- **Its tests have passed.** Choose a [test profile](test-runs.md). A finished, passed run of that profile for the same commit is needed. Tugra looks for the run, it does not start one: start it from your CI, the API or the CLI. A failed run stops the deployment at once. When a commit was tested more than once, the newest run with a result counts; one that is still running is waited for.
- **Its image has no known vulnerabilities.** Choose the level that stops a deployment, from critical down to low. See [The image](#the-image).
- **Freeze hours.** Nothing new starts in them, once or every week. What waits starts when they end.

What was running keeps running while a new version waits, and also when it is stopped.

## When there is no test result

No run within the waiting time (60 minutes unless you change it), a run that broke or was cancelled, a run whose image was built from another commit, or a commit that could not be read: then *When there is no result* decides. *Do not deploy* is the default. *Deploy without it* never lets a **failed** run through.

## The image

The image is built (or pulled) first, on the server that builds the app. Its system packages and its npm and Python libraries are then read from a container that is made of the image and never started, and compared with the public lists that the [image scan](api.md#image-vulnerability-scan) uses. When it passes, exactly this image is deployed. When it does not, nothing was started, and an image for a registry was not pushed. The deployment names what was found.

- *Only when a fixed version of the package exists* leaves out what nobody can update yet. A finding without a level stops nothing.
- *Ignored for a while*: a vulnerability you have looked at stops nothing until the time you set. After it, it counts again.
- *When the image cannot be judged* decides when scanning is turned off on the instance, a list could not be fetched or is older than three days, the distribution has no list, or the image could not be read. *Do not deploy* is the default. What was found in the part that could be judged stops the deployment either way.
- It is not offered for a compose stack or an app on a cluster. An app that becomes one of them later counts as one that cannot be judged.
- A [settings file](export-settings.md) with such a rule can be applied where scanning is turned off, or to such an app. The comparison says that the rule is left out; an approval, the test and the freeze hours of the same gate are applied. A gate that has only such a rule changes nothing. Once scanning is on, applying the file again adds the rule.
- The first look can take some minutes, because the lists are fetched then. The deployment holds the app's turn in the queue meanwhile, and can be cancelled. A server that goes away during it makes the deployment fail, as in any other step.
- An image that passed is not looked at again by this. New vulnerabilities in what runs are shown on the app's page by the image scan.

## What is never held back

A rollback, an app that moves to another server, a preview, and whatever Tugra starts again after it stopped it itself, for example when a project moves.

## Deploy anyway

For an emergency. It needs the permission to deploy and to configure the app, and the audit log records who did it, for which commit and what was skipped. It skips what the deployment waits for or was stopped by. An image that has not been looked at yet is still looked at; when that stops it, *Deploy anyway* starts it then.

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

What was found in an image that was stopped is in `scan` of the deployment.

A deployment that waits is `QUEUED`, with the reasons in `gate`. One that was stopped is `CANCELLED`.
