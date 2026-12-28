# Connect GitHub

Deploy private repositories, and move apps that live in private repositories, by giving Tugra a **GitHub App** that can read them. Tugra creates the App for you in one click, or you can create it by hand and paste three values. The App is yours: Tugra never sees your GitHub password, and you can revoke it at any time.

Public repositories need none of this: paste the repository URL when you create the app.

## The quick way (one click)

1. Open **Git Sources** and press **Connect GitHub**.
2. Choose who can use it (one team, or every team), then press **Continue to GitHub**.
3. On GitHub, pick your account or an organisation and press **Create GitHub App**. Tugra fills in the name, permissions and webhook for you.
4. GitHub then asks where to install the App: pick the repositories and press **Install**. You land back in Tugra with the source ready.

To add another account or organisation later, press **Connect GitHub** again. If your panel is not reachable from the internet, Tugra tells you before you leave: deploys still work from the panel, only deploy-on-push needs the public address.

The rest of this page is the manual way, for when you want to create the App yourself (it stays under **Advanced** on the Git Sources page).

## Before you start

- A GitHub account that owns the repositories (or an organisation you can create Apps in).
- A Tugra panel with a public address that GitHub can reach, if you want deploy-on-push. Without it, deploys still work from the panel.
- About five minutes.

The steps below create the App by hand. Gitea, Forgejo and Codeberg are simpler: **Git Sources, Add Gitea / Forgejo / Codeberg**, then paste a personal access token with read access to repositories.

## Steps

### 1. Create the App on GitHub

1. Open GitHub, then **Settings, Developer settings, GitHub Apps, New GitHub App**. For an organisation, start from the organisation's settings instead.
2. **Name:** anything, for example `tugra-acme`. It must be unique on GitHub.
3. **Homepage URL:** your panel address.
4. **Webhook:** leave **Active** off for now. You can turn it on in step 4.
5. **Repository permissions:** set **Contents** to *Read-only* and **Metadata** to *Read-only*. Add **Pull requests** *Read-only* if you want preview apps for pull requests, and **Checks** and **Commit statuses** *Read-only* if a push should wait for its checks (step 5).
6. **Where can this GitHub App be installed?** Choose *Only on this account*. An App created on a personal account can only be installed there.
7. Press **Create GitHub App**.

### 2. Collect three values

1. On the App's page, copy the **App ID** (a number).
2. Scroll to **Private keys**, press **Generate a private key**. A `.pem` file downloads. Keep it safe: it is the App's password.
3. Press **Install App** in the sidebar, choose the account, and pick **All repositories** or only some. After installing, the address bar ends with `/installations/<number>`. That number is the **Installation ID**.

### 3. Paste them into Tugra

1. Open **Git Sources**.
2. Choose the team, then **Add GitHub App**.
3. Enter a name, the App ID, the Installation ID and the private key. Open the `.pem` file in a text editor and paste all of it, including the `BEGIN` and `END` lines.
4. Press **Add source**, then **List repos**. Your repositories appear.

When you create an app, pick **Private repository**, choose this source and a repository.

### 4. Deploy on push (optional)

1. In the App's settings on GitHub, set the **Webhook URL** to `https://<your panel domain>/webhooks/github/<source id>`. The source id is the id of the Git source you just added (it is in the `id` field of `GET /git-sources`).
2. Set a **Webhook secret** (any long random string) and enter the same secret on the Tugra source.
3. Under **Subscribe to events**, tick **Push**, and **Pull request** if you use previews.
4. Turn **Active** on and save.

### 5. Deploy only when the checks pass (optional)

Open the app, **Webhooks**, and turn on **Deploy only when the checks pass**. A push then waits until every check GitHub reports for its commit (GitHub Actions, other CI services) has passed, and Tugra deploys exactly that commit.

- A push with a failed check, or with no check at all, is not deployed. The app shows which check it was, and a **Deploy the branch now** button. If you re-run the check on GitHub within a day and it passes, the push is deployed.
- The newest push wins: it replaces one that is still waiting. An older push that GitHub delivers late or again is not deployed.
- The App needs **Checks** and **Commit statuses** *Read-only*. Apps that Tugra created before this feature do not have **Checks**: add it under **Permissions & events** in the App's settings on GitHub, then accept the new permission where the App is installed.
- Tugra asks GitHub once a minute. To deploy the moment the checks finish, also tick **Check suite** and **Status** under **Subscribe to events**.
- Previews do not wait for checks.

### 6. Show deployments on commits and pull requests (optional)

Open the app, **Webhooks**, and turn on **Show deployments on commits and pull requests**.

- Each new deployment sets a status on its commit, named `tugra/<environment>/<app>`: waiting or deploying (when the commit is known before the build), deployed, failed or cancelled. A rollback sets none.
- A preview keeps **one** comment on its pull request, with its state, its address and a link to the deployment. The comment is edited when something changes, and says so when the preview is removed.
- Everybody who can see the repository sees them. They hold the names of the app and the environment, the address of the preview and a link to your panel; no log, no error text and no variable.
- The App needs **Commit statuses** and **Pull requests** *Read and write*. Apps that Tugra created have both. Without the permission deploys go on as before, and the app shows that the last report was refused.
- A deployment never waits for a report. When the server does not answer or asks to slow down, Tugra tries again for a few hours.

It works the same with a Gitea, Forgejo or Codeberg source whose token may write to the repository, and with an app that has its own access token for GitHub, GitLab (scope `api`), Gitea or Forgejo. For a server of your own, choose what it is; it has to be reachable over https. A repository that is cloned with a deploy key cannot be written to.

## Does it affect the source?

Tugra clones your repositories with short-lived tokens it asks GitHub for. It does not push to them, create branches or change settings. It writes commit statuses and preview comments only for an app where you turned that on (step 6). The webhook only tells Tugra that something was pushed.

## Roll back

- In Tugra: **Git Sources**, delete the source. Apps that used it keep running but cannot pull new commits.
- On GitHub: **Settings, Developer settings, GitHub Apps**, then **Advanced, Delete GitHub App**, or just uninstall it from the account.
- If the private key leaked: generate a new one on GitHub, delete the old one, and update the source in Tugra.

## FAQ

**A repository is missing from the list.** The App is installed only on some repositories. On GitHub, open the installation and add it. Then press **List repos** again.

**It works for me but not for my other team.** Git Sources belong to a team. Add the source to the other team too, or ask the instance owner to share it with all teams.

**The App belongs to my personal account but the repositories are in an organisation.** Create the App under the organisation instead, or create it as *Any account* and install it on the organisation.

**What is the webhook secret for?** It proves a request really came from GitHub. Without it Tugra rejects the webhook, so deploy-on-push stays off but manual deploys keep working.
