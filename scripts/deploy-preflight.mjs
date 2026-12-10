#!/usr/bin/env node
// Checks, before .github/workflows/deploy.yml lets a job near the Vercel token, that the repository is set up so only an
// approved run on main can read it. It runs in a job with no environment, so it never sees an environment secret.
//
//   node scripts/deploy-preflight.mjs
//
// It fails unless both of these hold:
//   - the "production" environment exists and has at least one required reviewer
//   - VERCEL_TOKEN is not also a repository or organization secret, which any workflow on any branch could read
// It warns, without failing, unless the environment's deployment branches are a custom policy with exactly one rule,
// the branch main: some organizations can't set branch rules on the environment, and only collaborators can start a
// run from another branch. Without that rule, such a run could read VERCEL_TOKEN.
//
// Environment (set by the workflow): GITHUB_REPOSITORY, GITHUB_API_URL, GITHUB_TOKEN (read access is enough),
// REPO_LEVEL_VERCEL_TOKEN ("true" when `secrets.VERCEL_TOKEN` is non-empty in a job without an environment; the
// workflow passes the comparison, never the secret), DEPLOY_ENVIRONMENT (default production).
// It writes what it found to $GITHUB_STEP_SUMMARY when that is set. Exit codes: 0 ready, 1 not ready, 2 bad usage.

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SETUP_DOC = 'docs/deploy.md#one-time-setup';

/**
 * What is wrong with the environment, from the two API answers. `environment` is GET .../environments/<name> (null for
 * a 404), `policies` is GET .../deployment-branch-policies. Returns `{ problems, warnings, notes }`, lists of sentences. Problems stop the deploy; warnings and notes don't.
 */
export function evaluate({ name, environment, policies, repoLevelSecret }) {
  const problems = [];
  const warnings = [];
  const notes = [];
  if (repoLevelSecret) {
    problems.push(`VERCEL_TOKEN is a repository or organization secret. Any workflow on any branch can read one of those, so delete it there (Settings, Secrets and variables, Actions, Repository secrets) and keep it only as a secret of the ${name} environment.`);
  }
  if (!environment) {
    problems.push(`The ${name} environment does not exist. Create it with Deployment branches limited to main and at least one required reviewer, then add VERCEL_TOKEN to it as an environment secret.`);
    return { problems, warnings, notes };
  }
  const rules = Array.isArray(environment.protection_rules) ? environment.protection_rules : [];
  const reviewers = rules.filter((r) => r.type === 'required_reviewers').flatMap((r) => r.reviewers ?? []);
  if (!reviewers.length) problems.push(`The ${name} environment has no required reviewers, so a deploy would start without anyone approving it. Add at least one under Settings, Environments, ${name}, Required reviewers.`);

  const branchPolicy = environment.deployment_branch_policy;
  const list = Array.isArray(policies?.branch_policies) ? policies.branch_policies : [];
  const onlyMain = list.length === 1 && list[0].name === 'main' && (list[0].type ?? 'branch') === 'branch';
  if (!branchPolicy) warnings.push(`The ${name} environment accepts deployments from every branch. Set Deployment branches and tags to "Selected branches and tags" with the single rule main.`);
  else if (branchPolicy.custom_branch_policies !== true) warnings.push(`The ${name} environment accepts deployments from every protected branch. Set Deployment branches and tags to "Selected branches and tags" with the single rule main.`);
  else if (!onlyMain) warnings.push(`The ${name} environment's deployment branch rules are ${list.length ? list.map((p) => `${p.type ?? 'branch'} ${JSON.stringify(p.name)}`).join(', ') : 'empty'}; they must be exactly one rule, the branch main.`);

  if (environment.can_admins_bypass !== false) notes.push(`Repository admins can bypass the ${name} environment's rules. Turn off "Allow administrators to bypass configured protection rules" to make the review apply to them too.`);
  if (reviewers.length && !rules.some((r) => r.type === 'required_reviewers' && r.prevent_self_review)) notes.push('Whoever starts a deploy can approve it themselves. Turn on "Prevent self-review" once there are two or more reviewers.');
  return { problems, warnings, notes };
}

/** GET a GitHub API path. Retries once without the token if it is refused: these endpoints are public for a public repository. */
async function getJson(fetchImpl, api, path, token) {
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'drift-bean-deploy-preflight' };
  let res = await fetchImpl(`${api}${path}`, { headers: token ? { ...headers, authorization: `Bearer ${token}` } : headers });
  if (token && (res.status === 401 || res.status === 403)) res = await fetchImpl(`${api}${path}`, { headers });
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error(`GET ${path} answered ${res.status}`);
  return res.json();
}

export async function run({ env, stdout = process.stdout, stderr = process.stderr, fetchImpl = fetch }) {
  const repo = env.GITHUB_REPOSITORY;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    stderr.write('GITHUB_REPOSITORY must be owner/repo.\nFIX: Run this from the deploy workflow, or set GITHUB_REPOSITORY.\n');
    return 2;
  }
  const name = env.DEPLOY_ENVIRONMENT || 'production';
  const api = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const base = `/repos/${repo}/environments/${encodeURIComponent(name)}`;
  let environment;
  let policies;
  try {
    environment = await getJson(fetchImpl, api, base, env.GITHUB_TOKEN);
    if (environment?.deployment_branch_policy?.custom_branch_policies) policies = await getJson(fetchImpl, api, `${base}/deployment-branch-policies?per_page=100`, env.GITHUB_TOKEN);
  } catch (err) {
    stderr.write(`Could not read the ${name} environment's settings: ${err.message}.\nFIX: Run the workflow again; if it keeps failing, check the GitHub status page.\n`);
    return 1;
  }
  const { problems, warnings, notes } = evaluate({ name, environment, policies, repoLevelSecret: env.REPO_LEVEL_VERCEL_TOKEN === 'true' });

  const lines = [];
  if (problems.length) {
    lines.push(`### Deploy is not set up safely yet`, '', `Nothing was deployed, and the job that can read VERCEL_TOKEN did not start. Fix these (${SETUP_DOC}):`, '');
    for (const p of problems) lines.push(`- ${p}`);
  } else {
    lines.push(`### Deploy preflight passed`, '', `The ${name} environment exists, it has required reviewers, and VERCEL_TOKEN is not a repository secret.`);
  }
  if (warnings.length) {
    const lead = problems.length
      ? `Also fix this, though it does not stop the deploy on its own: the ${name} environment is not limited to main, so a workflow run from another branch could read VERCEL_TOKEN. Only collaborators with write access can start one.`
      : `Warning: the deploy goes ahead, but the ${name} environment is not limited to main, so a workflow run from another branch could read VERCEL_TOKEN. Only collaborators with write access can start one.`;
    lines.push('', lead, '', ...warnings.map((w) => `- ${w}`));
  }
  if (notes.length) lines.push('', 'Worth considering:', '', ...notes.map((n) => `- ${n}`));
  const text = `${lines.join('\n')}\n`;
  stdout.write(text);
  if (env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(env.GITHUB_STEP_SUMMARY, text);
    } catch {
      /* the summary is a courtesy */
    }
  }
  if (warnings.length && env.GITHUB_ACTIONS === 'true') for (const w of warnings) stdout.write(`::warning title=Deploy branches not limited to main::${w}\n`);
  if (problems.length && env.GITHUB_ACTIONS === 'true') stdout.write(`::error title=Deploy is not set up safely::${problems.length} problem${problems.length === 1 ? '' : 's'}: see the job summary and ${SETUP_DOC}\n`);
  return problems.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run({ env: process.env });
}
