# Deploy

Drift Bean Demo is two Node apps: a storefront and its API. Locally, `npm run dev` starts both. On Vercel, deploy them as **two projects connected to one repository**. The deploy button starts the API setup; it does not configure the tenant or deploy both apps in one click.

[Requirements](#what-every-host-needs) · [Vercel](#vercel) · [Keep deployments updated](#keep-your-deployment-up-to-date) · [Deploy from GitHub](#deploy-from-github) · [Monitor a deployed store](#monitor-a-deployed-store) · [Production checklist](#production-checklist)

## What every host needs

1. **Public https URLs.** Agents refuse plain http. Both apps need one: the storefront (`https://store.example.com`) and the API (`https://api.example.com`).
2. **Environment variables** (below). Never commit them.
3. **Tenant configuration.** Complete [tenant setup](tenant-setup.md), then use the production hosts in [Enable Poppy for a public store](tenant-setup.md#4-enable-poppy-for-a-public-store). Review its dry-run plan before applying it, preserve existing callback/logout/web-origin entries, and [register each allowed agent](tenant-setup.md#5-register-an-agent) with explicit scopes and DPoP. Run `auth0 poppy doctor <store-host>` after deployment.
4. **Shared storage** before you run more than one instance (see the [checklist](#production-checklist)).

## Deploy settings

| | Storefront | Carts API |
|---|---|---|
| Directory | `apps/web` | `apps/carts-api` |
| Install | `npm ci` | `npm ci` |
| Build | `npm run build` | none |
| Start | `npm start` | `npm start` |
| Port | `PORT`, default 3000 | `PORT`, default 4001 |
| Node | 22 | 22 |

Use the repository root as the build context, even when the app's working directory is a subdirectory. On Vercel, enable **Include source files outside of the Root Directory** so the monorepo's shared files are available.

## Environment

| Variable | Storefront | API | Value |
|---|---|---|---|
| `AUTH0_DOMAIN` | yes | yes | Your tenant or its custom domain. Must match `auth.issuer` in `apps/web/poppy.json` |
| `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET` | yes | | The storefront's Regular Web Application |
| `STOREFRONT_CLIENT_ID` | | yes | The storefront's client ID (the same value as its `AUTH0_CLIENT_ID`). The API takes a token without a Poppy Session as the customer's only when the storefront holds it (`azp`); every other client's token gets 403. Locally the API reads `AUTH0_CLIENT_ID` from the shared `.env.local` instead |
| `AUTH0_SECRET` | yes | | A new `openssl rand -hex 32`. Never reuse the development one |
| `APP_BASE_URL` | yes | | `https://` plus your store host |
| `AUTH0_AUDIENCE` | yes | yes | The API identifier. Local testing uses `http://localhost:4000`; for a public store use an https identifier such as `https://api.<your-store>`, because the discovery documents publish it as a protected resource and the Poppy specification requires https URLs there. It is a name, not a URL that's fetched |
| `CARTS_API_URL` | yes | | The API's URL as the storefront reaches it. Use an internal address if both run in the same network |
| `PUBLIC_ORIGIN` | | yes | The API's public https origin. Agents sign it into every request, so it must match exactly |
| `POPPY_AGENTS` | | yes | Only the agents you allow (client metadata URLs), comma-separated. Unset means the Poppy Playground; an empty value accepts none |
| `POPPY_AGENT_IDS` | | optional | Agents linked to an Auth0 agent, by Auth0 agent ID (`agt_…`) or client ID (`tpc_…`), comma-separated. A linked agent's Session reaches the API in the `act` claim of the storefront's token with its agent ID, not its URL, so `POPPY_AGENTS` can't name it. Unset: no linked agent is accepted |
| `NODE_ENV` | `production` | `production` | Set it on every non-Vercel host (Vercel sets it). `production` refuses the development opt-ins below and test-agent mode |
| `CARTS_API_DEV_TOOLS` | | never | `1` opens `GET /activity` (every request, to callers with no credentials) and `POST /__dev/sessions/:key/end`. Off unless set; `npm run dev` sets it; refused with `NODE_ENV=production` |
| `POPPY_ALLOW_PRIVATE_AGENT_ADDRESSES` | | never | `1` lets the API fetch agent metadata from localhost and private addresses. Off unless set; `npm run dev` sets it; refused with `NODE_ENV=production` |
| `SHOW_DEBUG_DETAILS` | optional | | `1` shows the Carts API's address on `/debug` in a production build. Leave it unset when `CARTS_API_URL` is an internal address |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | | optional | [Upstash Redis](https://upstash.com) credentials (`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` also work). With them, carts, orders and Poppy Sessions are shared by every instance. Without them, the API keeps them in memory |
| `POPPY_DOMAIN` | optional | | Your store host (no scheme or port) if it differs from `APP_BASE_URL` |
| `PORT` | optional | optional | Listen port |

Never set `POPPY_TEST_AGENT`, `CARTS_API_DEV_TOOLS` or `POPPY_ALLOW_PRIVATE_AGENT_ADDRESSES` in production. The API refuses to start with any of them when `NODE_ENV=production`, and leaves the dev tools off whenever they are unset.

The storefront imports `apps/web/poppy.json`, the document `auth0 poppy setup --out apps/web/poppy.json` writes, and hands it to the SDK as it is. The file is gitignored, so a hosted build writes it from `apps/web/poppy.example.json` with `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID` and your public host (`POPPY_DOMAIN`, else `APP_BASE_URL`), plus `CARTS_API_URL` for the `apis` entry when it is https: set them at **build** time as well as at run time. To serve your own edited document instead, commit it under another name and copy it to `apps/web/poppy.json` in the build command.

---

## Vercel

Choose how to get your repository first:

- **Stay close to the sample:** [fork the sample](https://github.com/atko-cic/auth0-poppy-sample/fork), then import your fork into Vercel. This preserves the upstream relationship and makes [updates](#keep-your-deployment-up-to-date) easier.
- **Start an independent copy:** use the deploy button below. It creates a repository and the API project. It is a starting snapshot, not a subscription to future sample changes.

[![Deploy the API to Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fatko-cic%2Fauth0-poppy-sample&root-directory=apps%2Fcarts-api&project-name=driftbean-carts-api&repository-name=driftbean-poppy-sample&env=AUTH0_DOMAIN%2CAUTH0_AUDIENCE%2CSTOREFRONT_CLIENT_ID%2CPOPPY_AGENTS&envDescription=Your%20Auth0%20tenant%20domain%2C%20the%20API%20identifier%2C%20the%20storefront%27s%20client%20ID%2C%20and%20the%20agents%20you%20allow&envLink=https%3A%2F%2Fgithub.com%2Fatko-cic%2Fauth0-poppy-sample%2Fblob%2FHEAD%2Fdocs%2Fdeploy.md%23environment)

1. **Deploy the API.** For a fork, choose **Add New → Project** in Vercel and import your fork; for a copy, use the button. Set Root Directory to `apps/carts-api`, enable **Include source files outside of the Root Directory**, and supply the API [environment variables](#environment). Copy the resulting API URL. The API uses Vercel's production hostname as its public origin; set `PUBLIC_ORIGIN` when using a custom domain.
2. **Deploy the storefront from the same repository.** Choose **Add New → Project**, import that repository again, and set Root Directory to `apps/web`. Enable **Include source files outside of the Root Directory**. Supply the storefront [environment variables](#environment), including `CARTS_API_URL` from step 1 and its expected `APP_BASE_URL`. Verify the actual hostname after deployment; correct `APP_BASE_URL` and redeploy if Vercel assigned a different one.
3. **Configure Auth0 for those hosts.** Follow [public-store setup](tenant-setup.md#4-enable-poppy-for-a-public-store) and [agent registration](tenant-setup.md#5-register-an-agent), preserving existing tenant URLs. Run `auth0 poppy doctor <store-host>` and the [browser and real-agent walkthroughs](testing.md).
4. **Check both Git connections.** Both Vercel projects should follow the same repository and production branch. Changes to an app then deploy from your repository; a deployment does not change Auth0 configuration for you.

Do not use a second clone button for the storefront: that creates a second repository and makes the two apps harder to keep together.

**Deployment Protection.** New Vercel projects can require a Vercel login to view them. That also blocks agents and Auth0's hand-off. Turn it off for the storefront and the API (Project → Settings → Deployment Protection) when you test with a real agent.

**Storage.** Vercel runs the API as functions, with separate memory for each instance. Configure the included Redis adapter or implement the storage contracts with your database before retaining customer data. Carts, orders and Poppy sessions can use shared storage; rate limits and activity history still need separate shared implementations. See the [production checklist](#production-checklist).

## Keep your deployment up to date

**Vercel automatically deploys commits from your connected repository. It does not automatically pull changes from the original sample into your fork or deploy-button copy.** Updating code and deploying that code are two separate steps.

### Recommended: fork, review, deploy

```text
Sample repository → update pull request in your fork → review and checks
                 → merge into your production branch → Vercel deploys each affected app
```

1. Fork the sample and connect both Vercel projects to that fork as described above.
2. When the sample changes, open the fork in GitHub and use **Sync fork → Update branch**, or open an upstream-update pull request when you need to review or reconcile local changes. Use GitHub's [fork-sync guide](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/syncing-a-fork). **Syncing the production branch directly can deploy immediately**; use a review branch and pull request for production stores.
3. Run the repository checks, review both apps' preview deployments, and test sign-in, guest-cart merge, agent approval, checkout and disconnect before merging. A preview hostname needs its own matching Auth0/Poppy configuration; a successful build alone does not verify these flows.
4. Merge the update into the branch both Vercel projects track. Vercel deploys projects affected by the change; a docs-only update may be skipped by monorepo build settings. If both apps changed, verify both deployments. Their deployments are independent, not atomic.

Local customizations can conflict with upstream changes. Resolve those conflicts in the update branch; do not reset or force-push over the developer's work. Environment variables and Auth0 settings are not synced from Git: read any setup changes and apply them separately, with approval. Updates to stored data may also need a migration or backup before rollout.

### Can it be automatic?

Yes. An **opt-in scheduled GitHub Action in the developer's fork** can fetch a selected upstream branch or release and open or refresh an update pull request. Keep the merge manual by default. Require CI and the app checks above, give the updater only the repository permissions it needs, and keep tenant credentials out of the sync job. Make sure the PR creation mechanism triggers the required CI and Vercel checks; do not assume updates created with `GITHUB_TOKEN` trigger every downstream workflow.

An untouched demo can explicitly opt into auto-merge after required checks. Do not enable that by default for customized or production deployments: upstream code changes could otherwise change authentication, data handling or behavior without the developer's review.

**This repository does not currently install or enable a scheduled updater.** The deploy button only creates the copy and starts deployment; following this guide does not silently authorize future upstream changes.

### Already used the deploy button?

Your copy will still redeploy when you push changes to it. For upstream updates, compare and port changes into a review branch, or create a fresh fork and deliberately move your customizations before reconnecting both Vercel projects. Do not assume a deploy-button copy is a GitHub fork or that it shares mergeable history; review its history before adding an upstream remote or merging.

See [Vercel's Git deployment behavior](https://vercel.com/docs/deployments/git) and [Deploy Button documentation](https://vercel.com/docs/deploy-button).


## Deploy from GitHub

This repository can deploy itself to the two Vercel projects. [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) runs [`scripts/deploy.mjs`](../scripts/deploy.mjs) when `apps/` or `package.json` changes on `main`, or when someone with write access starts it from the Actions tab. GitHub holds only a Vercel token and the IDs of your Vercel team and projects. Every other setting (`AUTH0_*`, `APP_BASE_URL`, `POPPY_DOMAIN`, `CARTS_API_URL`, `STOREFRONT_CLIENT_ID`, `POPPY_AGENT_IDS`, the Redis credentials) stays in the two Vercel projects' environment variables, so GitHub never needs them.

It assumes the two Vercel projects exist and are set up as in [Vercel](#vercel) above: Root Directory `apps/carts-api` and `apps/web`, **Include source files outside of the Root Directory** on, and the [environment](#environment) filled in. One thing to decide first: **if a Vercel project is connected to this repository's Git, Vercel already deploys every push to `main`.** Deploy one way or the other. Either disconnect Git (Project → Settings → Git) before you turn this workflow on, or leave the workflow unconfigured.

What a deploy does:

1. A **preflight** job, which can't read the token, checks that the [`production` environment is protected](#one-time-setup) and that `VERCEL_TOKEN` isn't a repository secret. If the environment is missing, has no required reviewers, or `VERCEL_TOKEN` is a repository secret, it stops there and lists what to fix. If the environment isn't limited to `main`, it only warns, and the deploy goes on.
2. The deploy job waits for a required reviewer to approve it, then installs the Vercel CLI from [`tools/vercel-cli/package-lock.json`](../tools/vercel-cli/package-lock.json) with `npm ci`. That pins one exact version and every dependency's hash; nothing is fetched by version name when the deploy runs.
3. Exports the commit with `git archive`, so nothing untracked or ignored (`.env.local`, `node_modules`) is uploaded.
4. Deploys the **Carts API**, then the **storefront**, each with `vercel deploy --prod --yes`. The Vercel CLI takes the team and project from `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` in the environment instead of from `.vercel/project.json`.
5. Runs the [live check](#monitor-a-deployed-store) before the first deploy and after the last, for up to two minutes while the new deployment settles. If it still fails, the run fails and prints the [rollback commands](#roll-back). A failure that was already there before the deploy is marked as such. **It never rolls back by itself.**

### One-time setup

**Every step here is required. Don't let the workflow deploy until all of them are done;** the preflight refuses to start a deploy until step 4 and step 3's required reviewers are done, but it only warns about step 3's `main`-only rule, so a deploy can go ahead without that rule. Steps 3 to 5 need admin access to the GitHub repository. You also need a Vercel team member who can deploy to production.

1. **Create a Vercel token.** In Vercel, open your account's **Settings → Tokens → Create Token**. Set **Scope** to your Vercel team (not your whole account), and set an expiry. A token can do anything its account can do in that team, on every project, so see [what protects the token](#what-protects-the-token) before you choose the account.
2. **Find the IDs.** Your team's ID is under **Team Settings → General → Team ID** (`team_…`). Each project's ID is under **Project → Settings → General → Project ID** (`prj_…`). After `vercel link`, `.vercel/project.json` holds both as `orgId` and `projectId`.
3. **Create the `production` environment, allow only `main`, and require a reviewer.** Replace `OWNER/REPO`, and use the numeric ID of the reviewer (`gh api users/LOGIN --jq .id`) or of a team (`gh api orgs/ORG/teams/SLUG --jq .id`, with `"type": "Team"`):

   ```sh
   gh api --method PUT repos/OWNER/REPO/environments/production --input - <<'JSON'
   {
     "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true },
     "reviewers": [{ "type": "User", "id": 1234567 }]
   }
   JSON
   gh api --method POST repos/OWNER/REPO/environments/production/deployment-branch-policies -f name=main -f type=branch
   ```

   In the web interface: **Settings → Environments → New environment** `production`. Under **Deployment branches and tags**, choose **Selected branches and tags** and add the one rule `main`. Under **Required reviewers**, add at least one person or team. Consider **Prevent self-review**, and clearing **Allow administrators to bypass configured protection rules**. Required reviewers are enforced: the preflight stops the deploy without them. The branch rule is strongly recommended but only warned about, because some organizations can't set it on the environment: without it, a collaborator with write access could run the workflow from another branch and read the token.
4. **Put the token in the environment, and only there.** `VERCEL_TOKEN` must be a secret of `production`, never a repository or organization secret: a repository secret can be read by a workflow on any branch, by anyone who can push one. The preflight fails if a repository-level `VERCEL_TOKEN` exists.

   ```sh
   gh secret set VERCEL_TOKEN --env production --repo OWNER/REPO        # prompts for the value; it is not echoed
   gh variable set VERCEL_ORG_ID --env production --repo OWNER/REPO --body "team_..."
   gh variable set VERCEL_API_PROJECT_ID --env production --repo OWNER/REPO --body "prj_..."
   gh variable set VERCEL_WEB_PROJECT_ID --env production --repo OWNER/REPO --body "prj_..."
   ```

   | Name | Where | Value |
   |---|---|---|
   | `VERCEL_TOKEN` | `production` environment secret | The token from step 1 |
   | `VERCEL_ORG_ID` | `production` environment secret or variable | Your Vercel team's ID |
   | `VERCEL_API_PROJECT_ID` | `production` environment secret or variable | The Carts API project's ID |
   | `VERCEL_WEB_PROJECT_ID` | `production` environment secret or variable | The storefront project's ID |
   | `LIVE_STORE_URL` | repository variable, optional | Your store's public https URL, for the deploy check and the [hourly check](#monitor-a-deployed-store). Without it both use `https://driftbeandemo.com` |

   The IDs are not secret; the workflow reads each one from a secret first, then from a variable. A secret's value is masked in logs, so as variables they stay readable in the plan and the rollback commands.

   **If your organization syncs GitHub secrets from a secrets manager,** create the `production` environment there, with these four values as secrets of that environment (not repository secrets). A sync of that kind usually creates the GitHub environment but not its protection rules: a repository admin then sets step 3's deployment branch rule and required reviewers on the GitHub environment. The preflight refuses to deploy until the required reviewers are there, and warns, without stopping, while the branch rule is missing.
5. **Protect `main`, and turn on code owners.** Require pull requests with an approving review before merging to `main`, and **Require review from Code Owners**: [`.github/CODEOWNERS`](../.github/CODEOWNERS) names who must approve changes to the workflows, the deploy scripts and the Vercel CLI's lockfile.
6. **Try it.** In the **Actions** tab choose **Deploy → Run workflow**. A reviewer approves the `production` deployment, and the run deploys. If a secret or variable is missing, the first step lists exactly which.

The workflow runs only in `auth0-samples/auth0-poppy-sample`, and only from `main`. In a copy of this repository, change the repository name in both jobs' `if:` in `deploy.yml`. It never runs for a pull request or a fork, and the token appears in no log: GitHub masks secrets, and `deploy.mjs` redacts it from everything it prints.

### What protects the token

| Guard | Protects against |
|---|---|
| `VERCEL_TOKEN` is a `production` environment secret, and the preflight fails if a repository secret of that name exists | A workflow pushed on any branch reading the token |
| The environment allows only `main`, if you set that rule (the preflight warns, but doesn't stop the deploy, when it's missing) | Someone with write access editing the `if:` guard on a branch and starting the workflow from there: GitHub refuses the job before the token is available. Without this rule, nothing stops that run from reading the token |
| Required reviewers on the environment | A merge to `main`, or a manual run, deploying without someone approving it |
| Branch protection and code owners on `main` | A change to the workflow, the deploy script or the CLI's lockfile reaching `main` without its owner's review |
| The Vercel CLI from a lockfile, actions pinned to commit SHAs, `persist-credentials: false` | A new release of the CLI or of an action running with the token; the job's GitHub token lingering on disk for later steps |

**What remains:** a Vercel token reaches every project in its scope, and Vercel tokens can't be limited to one project. Anyone who gets it can deploy, read environment variables or delete projects across that team. Keep the blast radius small: put the two projects in a **Vercel team of their own**, create the token from an account that is a member of only that team, give it an **expiry**, and renew it on a schedule. Admins who can bypass environment rules, and reviewers who approve without reading, also remain risks that settings can't remove. If the environment isn't limited to `main`, add to these any collaborator with write access, who could read the token from a run on another branch.

### The two workflows

| Workflow | Runs | Does |
|---|---|---|
| [`deploy.yml`](../.github/workflows/deploy.yml) | A push to `main` that changes `apps/**` or `package.json`; **Run workflow**, with a target of `both`, `api` or `web` | Checks the environment's protection, waits for approval, deploys, then checks the live site. One deploy at a time (`deploy-production`); a second waits |
| [`live-check.yml`](../.github/workflows/live-check.yml) | Hourly, at minute 23; **Run workflow**; and another workflow can call it | Runs the [live check](#monitor-a-deployed-store) and keeps one issue open while it fails |

A change that touches only the docs does not deploy.

### From your own machine

```sh
npm --prefix tools/vercel-cli ci                  # once: the pinned Vercel CLI, from its lockfile
read -rs VERCEL_TOKEN && export VERCEL_TOKEN      # or skip it: a logged-in CLI (tools/vercel-cli/node_modules/.bin/vercel login) is used
export VERCEL_ORG_ID=team_...
export VERCEL_API_PROJECT_ID=prj_...
export VERCEL_WEB_PROJECT_ID=prj_...

npm run deploy -- --dry-run     # prints the plan, with the token redacted, and runs nothing
npm run deploy                  # the API, then the storefront, then the live check
npm run deploy -- --only web    # one project: api or web
```

| Flag | Effect |
|---|---|
| `--only api\|web` | Deploy one project. Only that project's ID is required |
| `--dry-run` | Print the plan and exit 0. Nothing is exported, deployed or checked |
| `--no-verify` | Skip the live check before and after |
| `--allow-branch` | Deploy a branch other than `main`. Without it the script refuses |

It deploys the commit at `HEAD`, not your working tree, and says when you have uncommitted changes. It runs the CLI installed in `tools/vercel-cli`, and refuses, with the install command, if that is missing or isn't the version the lockfile pins. Exit codes: 0 deployed (and verified), 1 a deploy or the check failed, 2 bad usage, missing configuration or no CLI.

To move to a newer Vercel CLI, change the version in `tools/vercel-cli/package.json`, run `npm --prefix tools/vercel-cli install`, review the lockfile diff, and open a pull request. The code owners review it.

### Roll back

When the live check fails after a deploy, the output ends with the commands for each project that went out. Run them from the repository root, after `npm --prefix tools/vercel-cli ci`. They look like this, with your IDs:

```sh
VERCEL_ORG_ID=team_... VERCEL_PROJECT_ID=prj_... tools/vercel-cli/node_modules/.bin/vercel list --environment production --status READY --token "$VERCEL_TOKEN"
VERCEL_ORG_ID=team_... VERCEL_PROJECT_ID=prj_... tools/vercel-cli/node_modules/.bin/vercel rollback <previous-deployment-url> --token "$VERCEL_TOKEN"
```

The first lists the project's production deployments, newest first; take the one before the deploy that failed. Or open the project in Vercel, go to **Deployments**, choose the previous production deployment and **Promote**. A rollback applies to one project, so roll back both when both changed. It does not undo environment variables or Auth0 settings. Vercel can pause automatic assignment of production domains to new deployments after a rollback, so promote the fixed deployment in the dashboard to resume it.

Check first whether the failure is the deploy's. A tenant that is down, for example, fails `dns.issuer` before and after any deploy, and rolling back does not help.

### Scheduled workflows stop after 60 days

GitHub disables scheduled workflows in a public repository after 60 days without repository activity, and `live-check.yml` is one. It then stops without telling you. To turn it back on, open **Actions → Live check** and choose **Enable workflow**, or run `gh workflow enable live-check.yml --repo OWNER/REPO`. A new commit or other repository activity resets the 60 days. A quiet repository that depends on the monitor should have someone check it now and then, or run the check from a scheduler of its own: `npm run check:live -- <store-url>` exits 1 when something is wrong.

## Monitor a deployed store

`npm run check:live` looks at a deployed store the way a real agent does and says what is wrong and how to fix it. It needs the store's URL and nothing else: no credentials, no access to the tenant, only public requests. It works on any Poppy store, not only this sample, though two checks use the sample's routes (see below).

```sh
npm run check:live -- https://your-store.example.com
npm run check:live -- https://your-store.example.com --json        # one JSON report, for scripts
npm run check:live -- https://your-store.example.com --api https://api.example.com
```

It starts from the store URL and reads everything else from the store's own `/.well-known/poppy.json`: the issuer (your Auth0 tenant or its custom domain), the API (`apis[].url`) and `web.browser_session_endpoint`. `--api` names the API's origin when it is not the one listed there; `--timeout <ms>` changes the 10 second limit on each request. A request that fails on the network is retried once, and at most four run at a time.

### What it checks

| Check ids | What it looks at | A failure means |
|---|---|---|
| `dns.store`, `dns.api`, `dns.issuer` | The store, API and issuer hosts resolve | The host is gone or misconfigured. **`dns.issuer` is the one to fear:** the Auth0 tenant or its custom domain is unreachable, and the Poppy Playground stops with `queryA ENOTFOUND auth.<your store>`. The output names the CNAME that no longer resolves |
| `tls.store`, `tls.api`, `tls.issuer` | A valid certificate. A warning if one expires within 14 days | An expired, mismatched or untrusted certificate, or a managed certificate that is not renewing |
| `poppy.*` | `/.well-known/poppy.json`: a 200 with JSON, no redirect, no cookie; `protocol_version` `1.0`; `organization.domain` is the store's host; `auth.issuer` is https with a trailing slash; `auth.scopes` lists `poppy:browser-sign-in` when `web` is present; the browser-session endpoint is on the issuer's host; every `apis[].url` is https. `poppy.head` (a warning) checks that HEAD works too | Agents reject the store at discovery. The message names the field |
| `resource.*` | `/.well-known/oauth-protected-resource` names the store's origin and lists the issuer | Same, from the other discovery document |
| `issuer.*` | The issuer's `/.well-known/oauth-authorization-server`: the same issuer, trailing slash included; `protected_resources` lists the store; `scopes_supported` includes `poppy:browser-sign-in`; `jwks_uri` has keys | `issuer.protected-resources` failing means Poppy is not enabled for the store on the tenant (or the tenant was rebuilt), so real agents refuse the store at discovery |
| `api.*` | `GET /health` is 200; the OpenAPI document is 200 with an `openapi` field; an unauthenticated `GET /orders` is 401 with a Bearer or DPoP challenge that names a scope; a garbage `Poppy-Session` with `Poppy-Version: 1.0` is 400 `invalid_session` | The API is down, serves no description of itself, answers without verifying the caller (a 200 here is a security problem), or is not checking Sessions |
| `login.redirect`, `login.authorize` | `GET /auth/login` redirects (302 or 307) to the issuer's `authorize` endpoint with a `client_id` and a `redirect_uri` on the store. Following that URL (up to five redirects) ends on a 200 page on the issuer's host with no `error=` | A 500 on `/auth/login` means the SDK or the tenant configuration is broken, often because the tenant is unreachable. An `error=` names what Auth0 refused |
| `domain.same-site` | The store and the issuer share a registrable domain (a warning) | The Playground follows the browser join only within one. Put the tenant on a custom domain under the store's |
| `consistency.issuer` | `poppy.json`, the login redirect and the issuer's metadata name the same issuer | One deployment is pointed at two tenants |

`/orders` and `/auth/login` are this sample's routes: the first because it is the API's protected route, the second because the Next.js SDK serves it. On a store that routes them differently those two checks report it.

### Reading the output

```text
✓ dns.store                       Store host driftbeandemo.com resolves
✗ dns.issuer                      Issuer host resolves
- issuer.metadata                 skipped: auth.driftbeandemo.com does not resolve
...
Problems

✗ dns.issuer (error)
    What's wrong: Issuer host auth.driftbeandemo.com does not resolve (ENOTFOUND; it is a CNAME to ..., which has no address)
    How to fix:   The Auth0 tenant or its custom domain is unreachable. Check the tenant's status and the custom domain's CNAME. ...
```

- `✓` passed, `✗` an error, `!` a warning, `-` skipped. A check is skipped when what it needs is not available, so one broken host shows as one failure, not twenty.
- Each `✗` and `!` is followed by **What's wrong** and **How to fix**. Fix the first error first: a later one is often its consequence (a 500 on `/auth/login` follows from an unreachable tenant).
- Exit code 0 means no errors; **warnings do not fail the run**. 1 means at least one error. 2 means bad usage.
- `--json` prints one report: `ok`, `store_url`, `api_url`, `issuer`, `checked_at`, a `summary` of counts, and `checks`, each with `id`, `severity`, `title`, `status` (`pass`, `fail`, `warn`, `skip`), `message` and, for a failure, `fix`. The ids are stable.

### Run it on a schedule

[`live-check.yml`](../.github/workflows/live-check.yml) runs it every hour, with no secrets, and writes the result to the run's summary. While it fails there is **one** open issue, "Live demo is failing Poppy checks", with the label `live-check`, the failing checks, their fixes and a link to the run. Each later failing run updates that issue in place; the first run that passes comments "Recovered" and closes it. The issue quotes what servers answered, so that text is escaped first: it can't mention anyone, link an issue, or add a link, an image or HTML, and each quote is cut to a fixed length. A manual run with a `store_url` of its own reports in the run but leaves the issue alone.

In your own copy of the repository, set the `LIVE_STORE_URL` variable (**Settings → Secrets and variables → Actions → Variables**) to your store's URL; until it is set, a copy's scheduled runs do not start. [GitHub disables scheduled workflows after 60 days without repository activity](#scheduled-workflows-stop-after-60-days); re-enable the workflow as described there.

## Plain Node (a VM, bare metal, or a buildpack host)

Install with `npm run install:all`. Run each service from a separate terminal or process manager, with the repository root as the working directory:

```sh
# API
NODE_ENV=production PUBLIC_ORIGIN=https://api.example.com npm --prefix apps/carts-api start
```

```sh
# Storefront
npm --prefix apps/web run build
npm --prefix apps/web start
```

Put a reverse proxy or load balancer with TLS in front of each. Both apps honor `PORT`. Set `NODE_ENV=production` for both, and never set the API's development opt-ins (`CARTS_API_DEV_TOOLS`, `POPPY_ALLOW_PRIVATE_AGENT_ADDRESSES`, `POPPY_TEST_AGENT`).

---

## Production checklist

- [ ] **https everywhere.** Agents reject http.
- [ ] **Tenant URLs.** Run `auth0 poppy setup` and `auth0 apps update` with your hosts (above).
- [ ] **`PUBLIC_ORIGIN` is right.** It must be the API's exact public https origin. A mismatch gives `claim_mismatch` for every agent.
- [ ] **`NODE_ENV=production`, no dev opt-ins.** `CARTS_API_DEV_TOOLS`, `POPPY_ALLOW_PRIVATE_AGENT_ADDRESSES` and `POPPY_TEST_AGENT` are unset. `GET https://<api>/activity` with no credentials answers 401.
- [ ] **`STOREFRONT_CLIENT_ID` is set on the API.** Without it every customer token gets 403.
- [ ] **https API identifier.** `AUTH0_AUDIENCE` is an https identifier such as `https://api.<your-store>`, not `http://localhost:4000`.
- [ ] **Shared storage.** Set the Redis credentials (above) so carts, orders and Poppy Sessions are shared and survive restarts, or replace the stores in `apps/carts-api/src/storage/` with your own database. Without either, each instance has its own memory and a restart loses it.
- [ ] **Rate limits.** The limit in `policy.ts` is still per instance. Use a shared counter (for example Redis) when you scale out.
- [ ] **Activity log.** The request log is in memory per instance; agent connections (the agents page and disconnect) use the shared store when Redis is configured. `GET /activity` shows every request only with `CARTS_API_DEV_TOOLS=1`; otherwise it shows a signed-in customer their own entries. Send the log to your logging service as well.
- [ ] **Agent scopes.** Each agent's grant on the API includes the scopes it needs (`cart:write`, `orders:read`, `orders:write`), and the storefront asks for them at login. The API checks them for every signed-in agent.
- [ ] **Retries.** Clients that may retry `POST /orders` send an `Idempotency-Key` header; the API keeps each answer for 24 hours.
- [ ] **Discovery.** `https://<store>/.well-known/poppy.json` answers with your production `issuer`. Check it with `auth0 poppy doctor <store host>`.
- [ ] **Monitoring.** `npm run check:live -- https://<store>` passes, and something runs it on a schedule ([the hourly workflow](#monitor-a-deployed-store) or your own). A tenant or custom domain that disappears breaks every agent at discovery, and nothing else tells you.
- [ ] **Agents.** [Register each agent](tenant-setup.md#5-register-an-agent) with the API, required scopes and `--require-dpop`, and list its metadata URL in `POPPY_AGENTS` (or its Auth0 agent ID in `POPPY_AGENT_IDS` for a linked agent).
- [ ] **Order limit.** Review `maxOrderCents` in `policy.ts`.
- [ ] **Secrets.** `AUTH0_SECRET` and the client secret come from your host's secret store, not the repo.
