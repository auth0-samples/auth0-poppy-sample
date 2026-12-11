// Tests for scripts/deploy-preflight.mjs, with GitHub's API answers mocked: nothing here calls GitHub.
//
//   node --test scripts/test/

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { evaluate, run } from '../deploy-preflight.mjs';

// The shapes GitHub returns, as read from public repositories' environments.
const reviewers = { type: 'required_reviewers', prevent_self_review: true, reviewers: [{ type: 'User', reviewer: { login: 'someone' } }] };
const branchRule = { type: 'branch_policy' };
const SAFE = { name: 'production', can_admins_bypass: false, protection_rules: [reviewers, branchRule], deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
const MAIN_ONLY = { total_count: 1, branch_policies: [{ id: 1, name: 'main', type: 'branch' }] };

const check = (over = {}) => evaluate({ name: 'production', environment: SAFE, policies: MAIN_ONLY, repoLevelSecret: false, ...over });

describe('evaluate', () => {
  test('a protected environment with main only and no repository secret passes, with no notes', () => {
    assert.deepEqual(check(), { problems: [], warnings: [], notes: [] });
  });

  test('an environment open to every branch passes with a warning when it has reviewers', () => {
    const { problems, warnings } = check({ environment: { ...SAFE, deployment_branch_policy: null, protection_rules: [reviewers] } });
    assert.deepEqual(problems, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /from every branch/);
  });

  test('a repository or organization VERCEL_TOKEN fails', () => {
    const { problems } = check({ repoLevelSecret: true });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /VERCEL_TOKEN is a repository or organization secret/);
  });

  test('a missing environment fails', () => {
    assert.match(check({ environment: null }).problems.join(' '), /The production environment does not exist/);
  });

  test('no required reviewers fails', () => {
    const { problems } = check({ environment: { ...SAFE, protection_rules: [branchRule] } });
    assert.match(problems.join(' '), /no required reviewers/);
  });

  test('a required-reviewers rule with nobody in it fails', () => {
    const { problems } = check({ environment: { ...SAFE, protection_rules: [{ ...reviewers, reviewers: [] }, branchRule] } });
    assert.match(problems.join(' '), /no required reviewers/);
  });

  test('every branch, protected branches, or more than main warns but does not fail', () => {
    assert.match(check({ environment: { ...SAFE, deployment_branch_policy: null } }).warnings.join(' '), /from every branch/);
    assert.deepEqual(check({ environment: { ...SAFE, deployment_branch_policy: null } }).problems, []);
    assert.match(check({ environment: { ...SAFE, deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } } }).warnings.join(' '), /every protected branch/);
    for (const branch_policies of [[], [{ name: 'main', type: 'branch' }, { name: 'release/*', type: 'branch' }], [{ name: '*', type: 'branch' }], [{ name: 'main', type: 'tag' }]]) {
      const { problems, warnings } = check({ policies: { branch_policies } });
      assert.equal(problems.length, 0, JSON.stringify(branch_policies));
      assert.equal(warnings.length, 1, JSON.stringify(branch_policies));
      assert.match(warnings[0], /must be exactly one rule, the branch main/);
    }
  });

  test('a policy without a type is a branch rule (older environments)', () => {
    assert.deepEqual(check({ policies: { branch_policies: [{ name: 'main' }] } }).problems, []);
  });

  test('admin bypass and self-review are notes, not failures', () => {
    const { problems, notes } = check({ environment: { ...SAFE, can_admins_bypass: true, protection_rules: [{ ...reviewers, prevent_self_review: false }, branchRule] } });
    assert.deepEqual(problems, []);
    assert.equal(notes.length, 2);
  });
});

describe('run', () => {
  const answer = (status, body) => ({ status, json: async () => body });
  const capture = () => {
    let text = '';
    return { write: (s) => (text += s), get text() { return text; } };
  };
  const env = { GITHUB_REPOSITORY: 'owner/repo', GITHUB_API_URL: 'https://api.example.test', GITHUB_TOKEN: 'gh-token-do-not-print', REPO_LEVEL_VERCEL_TOKEN: 'false' };

  test('reads the environment and its branch policies, and passes', async () => {
    const urls = [];
    const fetchImpl = async (url, { headers }) => {
      urls.push(url);
      assert.equal(headers.authorization, 'Bearer gh-token-do-not-print');
      return url.endsWith('/environments/production') ? answer(200, SAFE) : answer(200, MAIN_ONLY);
    };
    const out = capture();
    assert.equal(await run({ env, stdout: out, stderr: capture(), fetchImpl }), 0);
    assert.deepEqual(urls, ['https://api.example.test/repos/owner/repo/environments/production', 'https://api.example.test/repos/owner/repo/environments/production/deployment-branch-policies?per_page=100']);
    assert.match(out.text, /Deploy preflight passed/);
    assert.ok(!out.text.includes('gh-token-do-not-print'));
  });

  test('reviewers but no branch rule: exit 0, with a warning annotation', async () => {
    const open = { ...SAFE, deployment_branch_policy: null, protection_rules: [reviewers] };
    const out = capture();
    const code = await run({ env: { ...env, GITHUB_ACTIONS: 'true' }, stdout: out, stderr: capture(), fetchImpl: async () => answer(200, open) });
    assert.equal(code, 0);
    assert.match(out.text, /Deploy preflight passed/);
    assert.match(out.text, /^::warning title=Deploy branches not limited to main::/m);
    assert.ok(!out.text.includes('::error'));
  });

  test('no reviewers and no branch rule: exit 1, and the summary never says the deploy goes ahead', async () => {
    const open = { ...SAFE, deployment_branch_policy: null, protection_rules: [] };
    const out = capture();
    const code = await run({ env: { ...env, GITHUB_ACTIONS: 'true' }, stdout: out, stderr: capture(), fetchImpl: async () => answer(200, open) });
    assert.equal(code, 1);
    assert.match(out.text, /Nothing was deployed/);
    assert.match(out.text, /no required reviewers/);
    assert.match(out.text, /Also fix this, though it does not stop the deploy on its own/);
    assert.match(out.text, /from every branch/);
    assert.ok(!out.text.includes('the deploy goes ahead'));
    assert.match(out.text, /^::error title=Deploy is not set up safely::1 problem:/m);
  });

  test('a 404 means the environment is missing: exit 1, with the fix in the summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'preflight-'));
    try {
      const summary = join(dir, 'summary.md');
      const out = capture();
      const code = await run({ env: { ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_ACTIONS: 'true' }, stdout: out, stderr: capture(), fetchImpl: async () => answer(404, {}) });
      assert.equal(code, 1);
      assert.match(readFileSync(summary, 'utf8'), /The production environment does not exist/);
      assert.match(out.text, /^::error title=Deploy is not set up safely::/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a refused token is retried without it, since the endpoints are public for a public repository', async () => {
    const calls = [];
    const fetchImpl = async (url, { headers }) => {
      calls.push(Boolean(headers.authorization));
      if (headers.authorization) return answer(403, {});
      return url.endsWith('/environments/production') ? answer(200, SAFE) : answer(200, MAIN_ONLY);
    };
    assert.equal(await run({ env, stdout: capture(), stderr: capture(), fetchImpl }), 0);
    assert.deepEqual(calls, [true, false, true, false]);
  });

  test('the repository secret check uses the flag the workflow passes', async () => {
    const fetchImpl = async (url) => (url.endsWith('/environments/production') ? answer(200, SAFE) : answer(200, MAIN_ONLY));
    const out = capture();
    assert.equal(await run({ env: { ...env, REPO_LEVEL_VERCEL_TOKEN: 'true' }, stdout: out, stderr: capture(), fetchImpl }), 1);
    assert.match(out.text, /VERCEL_TOKEN is a repository or organization secret/);
  });

  test('an API error fails closed', async () => {
    const err = capture();
    assert.equal(await run({ env, stdout: capture(), stderr: err, fetchImpl: async () => answer(500, {}) }), 1);
    assert.match(err.text, /answered 500/);
  });

  test('a bad GITHUB_REPOSITORY is a usage error', async () => {
    assert.equal(await run({ env: { ...env, GITHUB_REPOSITORY: 'nope' }, stdout: capture(), stderr: capture(), fetchImpl: async () => answer(200, SAFE) }), 2);
  });
});
