// Tests for scripts/deploy.mjs. No test deploys anything: the Vercel CLI, git and the live check are replaced by mocks,
// except two tests that install a fake Vercel CLI in a temporary tools/vercel-cli, to prove that the real lookup and
// child-process plumbing run it, refuse a missing or wrong version, and redact the token.
//
//   node --test scripts/test/

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, test } from 'node:test';
import { CHECKS } from '../check-live.mjs';
import { VERCEL_CLI_DIR, VERCEL_CLI_VERSION, buildPlan, findVercelCli, makeRedactor, resolveConfig, rollbackBlock, run } from '../deploy.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI = `${VERCEL_CLI_DIR}/node_modules/.bin/vercel`;
const FAKE_CLI = { entry: '/fake/vercel/dist/vc.js', version: VERCEL_CLI_VERSION };

/** A repository root with a fake Vercel CLI installed in tools/vercel-cli: it prints its arguments and two env vars. */
function fakeRoot({ version = VERCEL_CLI_VERSION, install = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-root-'));
  if (!install) return root;
  const pkgDir = join(root, VERCEL_CLI_DIR, 'node_modules', 'vercel');
  mkdirSync(join(pkgDir, 'dist'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'vercel', version, bin: { vc: './dist/vc.js', vercel: './dist/vc.js' } }));
  writeFileSync(join(pkgDir, 'dist', 'vc.js'), [
    "console.log('args: ' + process.argv.slice(2).join(' '));",
    "console.error('project: ' + process.env.VERCEL_PROJECT_ID + ', org: ' + process.env.VERCEL_ORG_ID);",
    "console.log('https://fake-deploy.vercel.app');",
  ].join('\n'));
  return root;
}

const TOKEN = 'vercel-token-do-not-print';
const ENV = { VERCEL_TOKEN: TOKEN, VERCEL_ORG_ID: 'team_fakeorg', VERCEL_API_PROJECT_ID: 'prj_fakeapi', VERCEL_WEB_PROJECT_ID: 'prj_fakeweb' };
const MAIN = { branch: 'main', sha: 'abc1234def5678abc1234def5678abc1234def56', dirty: false };

function capture() {
  let text = '';
  return { write: (s) => (text += s), get text() { return text; } };
}

/** A check-live report with the given ids failing. */
function report(failing = []) {
  const checks = CHECKS.map((c) => (failing.includes(c.id)
    ? { ...c, status: 'fail', severity: 'error', message: `${c.id} is broken`, fix: `fix ${c.id}` }
    : { ...c, status: 'pass', message: `${c.id} ok` }));
  const failed = failing.length;
  return { ok: failed === 0, store_url: 'https://driftbeandemo.com', api_url: null, issuer: null, checked_at: '2026-12-01T00:00:00.000Z', summary: { passed: checks.length - failed, warnings: 0, failed, skipped: 0 }, checks };
}

/** Runs the command with every outside effect mocked. `reports` is what the live check answers, in turn (the last repeats). */
function harness({ env = ENV, git = MAIN, vercel, reports = [report()], checkLive, localLogin = false, cli = FAKE_CLI } = {}) {
  const stdout = capture();
  const stderr = capture();
  const calls = [];
  const events = [];
  const checks = [];
  const queue = [...reports];
  let clock = 0;
  const deps = {
    git: () => git,
    exportSource: async () => {
      events.push('export');
      return { dir: '/tmp/fake-source', cleanup: async () => events.push('cleanup') };
    },
    vercelCli: () => cli,
    vercel: async (usedCli, args, options) => {
      calls.push({ cli: usedCli, args, env: options.env, cwd: options.cwd });
      events.push(`deploy:${options.env.VERCEL_PROJECT_ID}`);
      return vercel ? vercel(calls.length, args) : { code: 0, stdout: `https://deploy-${calls.length}.vercel.app\n` };
    },
    checkLive: async (options) => {
      events.push('check');
      checks.push(options);
      return checkLive ? checkLive(checks.length) : queue.length > 1 ? queue.shift() : queue[0];
    },
    sleep: async (ms) => { clock += ms; events.push(`sleep:${ms}`); },
    now: () => clock,
    hasLocalLogin: () => localLogin,
  };
  return {
    calls, events, stdout, stderr, checks,
    all: () => stdout.text + stderr.text,
    run: (argv = []) => run({ argv, env, root: '/nonexistent', stdout, stderr, deps }),
  };
}

describe('configuration', () => {
  test('every missing variable is named, and nothing runs', async () => {
    const h = harness({ env: {} });
    assert.equal(await h.run(), 2);
    for (const name of ['VERCEL_TOKEN', 'VERCEL_ORG_ID', 'VERCEL_API_PROJECT_ID', 'VERCEL_WEB_PROJECT_ID']) assert.match(h.stderr.text, new RegExp(`${name}:`));
    assert.match(h.stderr.text, /FIX: Set them \(see docs\/deploy\.md#deploy-from-github\)/);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.events, []);
  });

  for (const name of ['VERCEL_ORG_ID', 'VERCEL_API_PROJECT_ID', 'VERCEL_WEB_PROJECT_ID']) {
    test(`a missing ${name} is refused with its name`, async () => {
      const { [name]: _removed, ...env } = ENV;
      const h = harness({ env });
      assert.equal(await h.run(), 2);
      assert.match(h.stderr.text, new RegExp(`${name}:`));
      assert.equal(h.calls.length, 0);
    });
  }

  test('a blank value counts as missing', async () => {
    const h = harness({ env: { ...ENV, VERCEL_ORG_ID: '   ' } });
    assert.equal(await h.run(), 2);
    assert.match(h.stderr.text, /VERCEL_ORG_ID:/);
  });

  test('without a token: refused in CI, and on a machine with no Vercel login', async () => {
    const { VERCEL_TOKEN: _t, ...env } = ENV;
    const ci = harness({ env: { ...env, GITHUB_ACTIONS: 'true' }, localLogin: true });
    assert.equal(await ci.run(), 2);
    assert.match(ci.stderr.text, /VERCEL_TOKEN:/);
    const bare = harness({ env, localLogin: false });
    assert.equal(await bare.run(), 2);
    assert.match(bare.stderr.text, /VERCEL_TOKEN:/);
  });

  test('without a token, a logged-in Vercel CLI is used, and no --token is passed', async () => {
    const { VERCEL_TOKEN: _t, ...env } = ENV;
    const h = harness({ env, localLogin: true });
    assert.equal(await h.run(['--no-verify']), 0);
    assert.equal(h.calls.length, 2);
    for (const call of h.calls) assert.ok(!call.args.includes('--token'));
    assert.match(h.stdout.text, /Auth:\s+the Vercel CLI's own login/);
  });

  test('--only api needs only the API project, --only web only the storefront', async () => {
    const { VERCEL_WEB_PROJECT_ID: _w, ...apiOnly } = ENV;
    const api = harness({ env: apiOnly });
    assert.equal(await api.run(['--only', 'api', '--no-verify']), 0);
    assert.deepEqual(api.calls.map((c) => c.env.VERCEL_PROJECT_ID), ['prj_fakeapi']);

    const { VERCEL_API_PROJECT_ID: _a, ...webOnly } = ENV;
    const web = harness({ env: webOnly });
    assert.equal(await web.run(['--only', 'web', '--no-verify']), 0);
    assert.deepEqual(web.calls.map((c) => c.env.VERCEL_PROJECT_ID), ['prj_fakeweb']);

    // and still refuses when the one it needs is missing
    const missing = harness({ env: apiOnly });
    assert.equal(await missing.run(['--only', 'web']), 2);
    assert.match(missing.stderr.text, /VERCEL_WEB_PROJECT_ID:/);
  });

  test('--only takes api or web and nothing else; unknown flags are usage errors', async () => {
    for (const argv of [['--only', 'both'], ['--only'], ['--bogus']]) {
      const h = harness();
      assert.equal(await h.run(argv), 2, argv.join(' '));
      assert.match(h.stderr.text, /FIX: Run node scripts\/deploy\.mjs --help\./);
      assert.equal(h.calls.length, 0);
    }
  });

  test('LIVE_STORE_URL defaults to the demo, and is checked', async () => {
    assert.equal(resolveConfig({ argv: [], env: ENV }).config.storeUrl, 'https://driftbeandemo.com');
    assert.equal(resolveConfig({ argv: [], env: { ...ENV, LIVE_STORE_URL: 'https://shop.example.com/' } }).config.storeUrl, 'https://shop.example.com');
    assert.match(resolveConfig({ argv: [], env: { ...ENV, LIVE_STORE_URL: 'http://shop.example.com' } }).usage, /must be an https URL/);
    const h = harness({ env: { ...ENV, LIVE_STORE_URL: 'https://shop.example.com' } });
    await h.run();
    assert.ok(h.checks.every((c) => c.storeUrl === 'https://shop.example.com'));
  });

  test('it deploys main only, unless told otherwise', async () => {
    const feature = harness({ git: { ...MAIN, branch: 'feature/x' } });
    assert.equal(await feature.run(), 2);
    assert.match(feature.stderr.text, /Refusing to deploy the branch feature\/x to production/);
    assert.equal(feature.calls.length, 0);

    const detached = harness({ git: { ...MAIN, branch: '' } });
    assert.equal(await detached.run(), 2);
    assert.match(detached.stderr.text, /detached HEAD/);

    const allowed = harness({ git: { ...MAIN, branch: 'feature/x' } });
    assert.equal(await allowed.run(['--allow-branch', '--no-verify']), 0);
    assert.equal(allowed.calls.length, 2);
  });

  test('the pinned Vercel CLI is an exact version, not a range or a tag', () => {
    assert.match(VERCEL_CLI_VERSION, /^\d+\.\d+\.\d+$/);
  });

  test('the lockfile pins that version, and every package comes from the public npm registry with an integrity hash', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, VERCEL_CLI_DIR, 'package.json'), 'utf8'));
    const lockText = readFileSync(join(ROOT, VERCEL_CLI_DIR, 'package-lock.json'), 'utf8');
    const lock = JSON.parse(lockText);
    assert.deepEqual(Object.keys(pkg.devDependencies), ['vercel']);
    assert.equal(pkg.devDependencies.vercel, VERCEL_CLI_VERSION);
    assert.equal(lock.packages[''].devDependencies.vercel, VERCEL_CLI_VERSION);
    assert.equal(lock.packages['node_modules/vercel'].version, VERCEL_CLI_VERSION);
    const entries = Object.entries(lock.packages).filter(([key]) => key);
    assert.ok(entries.length > 1);
    for (const [key, entry] of entries) {
      assert.ok(entry.resolved?.startsWith('https://registry.npmjs.org/'), `${key} resolves from ${entry.resolved}`);
      assert.match(entry.integrity ?? '', /^sha512-/, `${key} has an integrity hash`);
    }
    assert.doesNotMatch(lockText, /jfrog|artifactory/i);
  });
});

describe('--dry-run', () => {
  test('prints the plan, redacted, and runs nothing', async () => {
    const h = harness();
    assert.equal(await h.run(['--dry-run']), 0);
    assert.deepEqual(h.events, [], 'no export, no deploy, no live check');
    const text = h.all();
    assert.ok(!text.includes(TOKEN));
    assert.match(text, /dry run: nothing will run/);
    assert.ok(text.includes(`VERCEL_PROJECT_ID=prj_fakeapi ${CLI} deploy --prod --yes --token ***`));
    assert.ok(text.includes(`Vercel CLI: vercel@${VERCEL_CLI_VERSION} from ${VERCEL_CLI_DIR} (installed from the lockfile)`));
    assert.doesNotMatch(text, /npx/);
    assert.match(text, /Commit:\s+abc1234 on main/);
    assert.match(text, /Dry run: nothing was deployed\./);
    // the plan lists the API first, then the storefront
    assert.ok(text.indexOf('1. Carts API') < text.indexOf('2. Storefront'));
    assert.ok(text.indexOf('prj_fakeapi') < text.indexOf('prj_fakeweb'));
  });

  test('with --only, plans one project', async () => {
    const h = harness();
    assert.equal(await h.run(['--dry-run', '--only', 'web']), 0);
    assert.match(h.stdout.text, /1\. Storefront/);
    assert.doesNotMatch(h.stdout.text, /Carts API \(/);
    assert.doesNotMatch(h.stdout.text, /prj_fakeapi/);
  });

  test('shows --no-verify in the plan', async () => {
    const h = harness();
    await h.run(['--dry-run', '--no-verify']);
    assert.match(h.stdout.text, /Verify:\s+skipped \(--no-verify\)/);
  });

  test('still refuses missing configuration', async () => {
    const h = harness({ env: { ...ENV, VERCEL_ORG_ID: '' } });
    assert.equal(await h.run(['--dry-run']), 2);
  });

  test('works before the CLI is installed, and says how to install it', async () => {
    const h = harness({ cli: { error: 'not installed', fix: 'install it' } });
    assert.equal(await h.run(['--dry-run']), 0);
    assert.match(h.stdout.text, /not installed yet: npm --prefix tools\/vercel-cli ci/);
  });
});

describe('deploying', () => {
  test('the API goes first, then the storefront, then the live check', async () => {
    const h = harness();
    assert.equal(await h.run(), 0);
    assert.deepEqual(h.events, ['check', 'export', 'deploy:prj_fakeapi', 'deploy:prj_fakeweb', 'cleanup', 'check']);
    const [api, web] = h.calls;
    for (const call of [api, web]) {
      assert.deepEqual(call.args, ['deploy', '--prod', '--yes', '--token', TOKEN]);
      assert.equal(call.cli, FAKE_CLI);
      assert.equal(call.env.VERCEL_ORG_ID, 'team_fakeorg');
      assert.equal(call.cwd, '/tmp/fake-source');
    }
    assert.equal(api.env.VERCEL_PROJECT_ID, 'prj_fakeapi');
    assert.equal(web.env.VERCEL_PROJECT_ID, 'prj_fakeweb');
    assert.match(h.stdout.text, /Live check passed/);
  });

  test('nothing is fetched at deploy time: no npx, no version tag in the arguments', async () => {
    const plan = buildPlan(resolveConfig({ argv: [], env: ENV }).config);
    for (const step of plan) assert.ok(!step.args.some((a) => /npx|vercel@|latest/.test(a)), step.args.join(' '));
  });

  test('a missing or wrong CLI is refused before anything runs, with the install command', async () => {
    for (const cli of [{ error: 'The Vercel CLI is not installed in tools/vercel-cli.', fix: 'Run npm --prefix tools/vercel-cli ci' }]) {
      const h = harness({ cli });
      assert.equal(await h.run(), 2);
      assert.match(h.stderr.text, /Cannot deploy: The Vercel CLI is not installed/);
      assert.match(h.stderr.text, /FIX: Run npm --prefix tools\/vercel-cli ci/);
      assert.deepEqual(h.events, [], 'no live check, export or deploy');
    }
  });

  test('findVercelCli finds the installed CLI, and refuses a missing install or another version', () => {
    const roots = [fakeRoot(), fakeRoot({ install: false }), fakeRoot({ version: '1.2.3' })];
    try {
      const [good, missing, wrong] = roots.map(findVercelCli);
      assert.equal(good.version, VERCEL_CLI_VERSION);
      assert.ok(good.entry.endsWith(join('node_modules', 'vercel', 'dist', 'vc.js')));
      assert.match(missing.error, /not installed/);
      assert.match(missing.fix, /npm --prefix tools\/vercel-cli ci/);
      assert.match(wrong.error, new RegExp(`vercel@1\\.2\\.3 installed, but the lockfile pins ${VERCEL_CLI_VERSION.replaceAll('.', '\\.')}`));
    } finally {
      for (const root of roots) rmSync(root, { recursive: true, force: true });
    }
  });

  test('a failed API deploy stops before the storefront', async () => {
    const h = harness({ vercel: () => ({ code: 1, stdout: '' }) });
    assert.equal(await h.run(), 1);
    assert.deepEqual(h.calls.map((c) => c.env.VERCEL_PROJECT_ID), ['prj_fakeapi']);
    assert.match(h.stderr.text, /The Carts API deploy failed \(exit 1\)/);
    assert.match(h.stderr.text, /The Storefront was not deployed/);
    assert.doesNotMatch(h.all(), /Roll back/); // nothing went out
    assert.equal(h.events.at(-1), 'cleanup');
  });

  test('a failed storefront deploy leaves the API deployed, and says how to roll it back', async () => {
    const h = harness({ vercel: (n) => (n === 2 ? { code: 1, stdout: '' } : { code: 0, stdout: 'https://api-deploy.vercel.app\n' }) });
    assert.equal(await h.run(), 1);
    assert.equal(h.calls.length, 2);
    assert.match(h.stdout.text, /Carts API\s+\(this deploy: https:\/\/api-deploy\.vercel\.app\)/);
    assert.match(h.stdout.text, /rollback <previous-deployment-url>/);
    // the rollback block covers only what went out
    assert.doesNotMatch(h.stdout.text.slice(h.stdout.text.indexOf('Roll back')), /prj_fakeweb/);
  });

  test('--no-verify never runs the live check', async () => {
    const h = harness();
    assert.equal(await h.run(['--no-verify']), 0);
    assert.deepEqual(h.checks, []);
    assert.match(h.stdout.text, /live check was skipped/);
  });
});

describe('verifying', () => {
  test('retries while the new deployment settles, then passes', async () => {
    const h = harness({ reports: [report(), report(['api.health']), report(['api.health']), report()] });
    assert.equal(await h.run(), 0);
    assert.equal(h.checks.length, 4); // before, then three tries after
    assert.equal(h.events.filter((e) => e.startsWith('sleep')).length, 2);
    assert.match(h.stdout.text, /attempt 1: 1 error \(api\.health\)/);
  });

  test('still failing after two minutes: exit 1, the failing checks and the rollback commands', async () => {
    const h = harness({ reports: [report(['dns.issuer']), report(['dns.issuer', 'api.health'])] });
    assert.equal(await h.run(), 1);
    const slept = h.events.filter((e) => e.startsWith('sleep')).length * 10_000;
    assert.ok(slept >= 110_000 && slept <= 130_000, `retried for about two minutes, slept ${slept} ms`);
    const text = h.stdout.text;
    assert.match(text, /The live check still fails after 120 s/);
    assert.match(text, /✗ dns\.issuer/);
    assert.match(text, /How to fix:   fix api\.health/);
    // what the deploy did not cause is told apart
    assert.match(text, /Failing: dns\.issuer \(already failing before this deploy\), api\.health \(new\)/);
    // the exact commands, for each project, storefront first
    const prefix = `VERCEL_ORG_ID=team_fakeorg VERCEL_PROJECT_ID=%s ${CLI}`;
    for (const id of ['prj_fakeweb', 'prj_fakeapi']) {
      const p = prefix.replace('%s', id);
      assert.ok(text.includes(`${p} rollback <previous-deployment-url> --token "$VERCEL_TOKEN"`), id);
      assert.ok(text.includes(`${p} list --environment production --status READY --token "$VERCEL_TOKEN"`), id);
    }
    assert.ok(text.indexOf('Storefront (this deploy') < text.indexOf('Carts API (this deploy'));
    assert.match(text, /Nothing was rolled back|nothing was rolled back/i);
    assert.equal(h.calls.length, 2, 'it never rolls back by itself');
  });

  test('when every failure was already there it says a rollback will not fix it', async () => {
    const h = harness({ reports: [report(['dns.issuer'])] });
    assert.equal(await h.run(), 1);
    assert.match(h.stdout.text, /Every failure was there before this deploy, so a rollback will not fix it\./);
  });

  test('a live check that throws after the deploy is a failed verification: rollback block, summary, exit 1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-crash-'));
    try {
      const file = join(dir, 'summary.md');
      const h = harness({
        env: { ...ENV, GITHUB_STEP_SUMMARY: file },
        checkLive: (n) => { if (n === 1) return report(); throw new Error(`Invalid URL ${TOKEN}\nsecond line`); },
      });
      assert.equal(await h.run(), 1);
      assert.equal(h.calls.length, 2, 'both projects were deployed');
      const text = h.stdout.text;
      assert.match(text, /attempt 1: the live check could not run \(Invalid URL \*\*\* second line\)/);
      assert.match(text, /✗ The live check could not run after 120 s: Invalid URL \*\*\* second line/);
      assert.match(text, /counts as a failed verification/);
      assert.match(text, /Roll back \(nothing was rolled back for you\)/);
      for (const id of ['prj_fakeweb', 'prj_fakeapi']) assert.ok(text.includes(`VERCEL_PROJECT_ID=${id} ${CLI} rollback <previous-deployment-url>`), id);
      const summary = readFileSync(file, 'utf8');
      assert.match(summary, /\*\*could not run\*\*/);
      assert.match(summary, /rollback <previous-deployment-url>/);
      assert.ok(!h.all().includes(TOKEN) && !summary.includes(TOKEN));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a live check that throws once after the deploy, then passes, is a pass', async () => {
    const h = harness({ checkLive: (n) => { if (n === 2) throw new Error('boom'); return report(); } });
    assert.equal(await h.run(), 0);
    assert.match(h.stdout.text, /attempt 1: the live check could not run \(boom\)/);
    assert.match(h.stdout.text, /Live check passed/);
  });

  test('a live check that crashes before the deploy does not stop the deploy', async () => {
    const h = harness({ checkLive: (n) => { if (n === 1) throw new Error('boom'); return report(); } });
    assert.equal(await h.run(), 0);
    assert.equal(h.calls.length, 2);
    assert.match(h.stdout.text, /Live check before the deploy: could not run/);
  });
});

describe('secrets', () => {
  let dir;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  test('the token never appears in the output of any outcome', async () => {
    const leaky = (n) => ({ code: n === 1 ? 1 : 0, stdout: `${TOKEN}\n`, error: `spawn failed for ${TOKEN}` });
    const outcomes = [
      harness(), // success
      harness(), // dry run, below
      harness({ vercel: () => leaky(1) }), // failed deploy that echoes the token
      harness({ reports: [report(), report(['api.health'])] }), // verification failure
      harness({ env: { ...ENV, VERCEL_ORG_ID: '' } }), // refused
    ];
    for (const [i, h] of outcomes.entries()) {
      await h.run(i === 1 ? ['--dry-run'] : []);
      assert.ok(!h.all().includes(TOKEN), 'the token is in the output');
    }
  });

  test('the step summary names the commit and the result, not the token', async () => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-summary-'));
    const file = join(dir, 'summary.md');
    const h = harness({ env: { ...ENV, GITHUB_STEP_SUMMARY: file }, reports: [report(), report(['api.health'])] });
    assert.equal(await h.run(), 1);
    const text = readFileSync(file, 'utf8');
    assert.match(text, /### Deploy of `abc1234`/);
    assert.match(text, /Carts API: deployed https:\/\/deploy-1\.vercel\.app/);
    assert.match(text, /Live check of https:\/\/driftbeandemo\.com: \*\*failed\*\*/);
    assert.match(text, /`api\.health`: api\.health is broken/);
    assert.ok(!text.includes(TOKEN));
  });

  test('the real CLI lookup and child-process plumbing run the installed CLI and redact the token it prints', async () => {
    dir = fakeRoot();
    const stdout = capture();
    const stderr = capture();
    const code = await run({
      argv: ['--no-verify'],
      env: { ...ENV, PATH: '' }, // no PATH: the CLI is found in tools/vercel-cli and run with this Node, not looked up
      root: dir, stdout, stderr,
      deps: { git: () => MAIN, exportSource: async () => ({ dir, cleanup: async () => {} }) },
    });
    assert.equal(code, 0, stderr.text);
    const text = stdout.text + stderr.text;
    assert.ok(!text.includes(TOKEN), 'the token reached the output');
    assert.match(text, /args: deploy --prod --yes --token \*\*\*/);
    assert.match(text, /project: prj_fakeapi, org: team_fakeorg/);
    assert.match(text, /project: prj_fakeweb, org: team_fakeorg/);
    assert.match(text, /✓ Carts API deployed: https:\/\/fake-deploy\.vercel\.app/);
  });

  test('makeRedactor replaces every occurrence, and does nothing without a token', () => {
    assert.equal(makeRedactor('abc')('x abc y abc'), 'x *** y ***');
    assert.equal(makeRedactor(undefined)('x abc'), 'x abc');
  });

  test('the rollback commands refer to $VERCEL_TOKEN, never to its value', () => {
    const { config } = resolveConfig({ argv: [], env: ENV });
    const text = rollbackBlock(config, buildPlan(config)).join('\n');
    assert.ok(!text.includes(TOKEN));
    assert.match(text, /--token "\$VERCEL_TOKEN"/);
  });
});
