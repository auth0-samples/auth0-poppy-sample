#!/usr/bin/env node
// Deploys the Drift Bean Demo to Vercel from a git checkout: the Carts API first, then the storefront, then a live check.
// It is what .github/workflows/deploy.yml runs, and it works the same from a laptop.
//
//   npm run deploy                     deploy the API, then the storefront, then verify the live site
//   npm run deploy -- --only api       one project: api or web
//   npm run deploy -- --dry-run        print the plan (the token redacted) and run nothing
//   npm run deploy -- --no-verify      skip the live check before and after
//   npm run deploy -- --allow-branch   deploy a branch other than main (the script refuses it otherwise)
//
// Environment (names only; values never print):
//   VERCEL_TOKEN            a Vercel token for your team. Optional on your own machine if the Vercel CLI is logged in
//   VERCEL_ORG_ID           your Vercel team's ID
//   VERCEL_API_PROJECT_ID   the Carts API project's ID (not needed with --only web)
//   VERCEL_WEB_PROJECT_ID   the storefront project's ID (not needed with --only api)
//   LIVE_STORE_URL          the public store URL to verify, default https://driftbeandemo.com
//
// It deploys the commit at HEAD, exported with `git archive` into a temporary directory, so nothing untracked or ignored
// (.env.local, node_modules) is uploaded. It refuses a branch other than main unless you pass --allow-branch.
// Each project is deployed with `vercel deploy --prod --yes`, with VERCEL_ORG_ID and VERCEL_PROJECT_ID in the child's
// environment. The Vercel CLI is the one tools/vercel-cli/package-lock.json pins, installed with
// `npm --prefix tools/vercel-cli ci`; nothing is fetched when the deploy runs. Root Directory, the framework and every
// environment variable live in the Vercel projects; this script sets none of them.
//
// The live check (scripts/check-live.mjs) runs once before the first deploy, so a failure that was already there can be
// told from one the deploy caused, and again after the last, for up to two minutes while the new deployment settles.
// If it still fails, the script exits 1 and prints the rollback commands. It never rolls back by itself.
// In GitHub Actions it also appends a short summary to $GITHUB_STEP_SUMMARY.
//
// Exit codes: 0 deployed (and verified) or a dry run, 1 a deploy or the verification failed, 2 bad usage, missing
// configuration, the Vercel CLI not installed, or a branch other than main.

import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkLive, oneLine, parseOrigin, renderTable } from './check-live.mjs';

const here = dirname(fileURLToPath(import.meta.url));
/** Where the Vercel CLI is installed from its lockfile, relative to the repository root. */
export const VERCEL_CLI_DIR = 'tools/vercel-cli';
export const VERCEL_CLI_INSTALL = `npm --prefix ${VERCEL_CLI_DIR} ci`;
/** The command to type for the installed CLI, from the repository root. */
const VERCEL_CLI_COMMAND = `${VERCEL_CLI_DIR}/node_modules/.bin/vercel`;
/**
 * The Vercel CLI that deploys: the exact version in tools/vercel-cli/package.json, which its lockfile also pins.
 * Never `latest`: a deploy must not change because a release shipped. Bump both on purpose.
 */
export const VERCEL_CLI_VERSION = JSON.parse(readFileSync(join(here, '..', VERCEL_CLI_DIR, 'package.json'), 'utf8')).devDependencies.vercel;
export const DEFAULT_STORE_URL = 'https://driftbeandemo.com';
const VERIFY_WINDOW_MS = 120_000;
const VERIFY_INTERVAL_MS = 10_000;
const CHECK_TIMEOUT_MS = 10_000;
const PROJECTS = {
  api: { name: 'Carts API', idVar: 'VERCEL_API_PROJECT_ID', dir: 'apps/carts-api' },
  web: { name: 'Storefront', idVar: 'VERCEL_WEB_PROJECT_ID', dir: 'apps/web' },
};
const ORDER = ['api', 'web']; // the API first: the storefront calls it
const VARIABLES = {
  VERCEL_TOKEN: `a Vercel token for your team (vercel.com/account/tokens, Scope: your team). In GitHub it is a secret of the production environment only. On your own machine you can log in once with \`${VERCEL_CLI_COMMAND} login\` instead`,
  VERCEL_ORG_ID: "your Vercel team's ID (Team Settings, General: Team ID)",
  VERCEL_API_PROJECT_ID: "the Carts API project's ID (Project Settings, General: Project ID)",
  VERCEL_WEB_PROJECT_ID: "the storefront project's ID (Project Settings, General: Project ID)",
};
const SETUP_DOC = 'docs/deploy.md#deploy-from-github';

/** The leading comment block of this file, for --help. */
const HELP = (() => {
  const lines = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1);
  return lines.slice(0, lines.findIndex((line) => !line.startsWith('//'))).join('\n').replace(/^\/\/ ?/gm, '');
})();

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());

/** Replaces every occurrence of the token with ***. Without a token it changes nothing. */
export function makeRedactor(token) {
  return (text) => (token ? String(text).split(token).join('***') : String(text));
}

/** The flags and the environment, or what is wrong with them: `{ help }`, `{ usage }`, `{ missing }` or `{ config }`. */
export function resolveConfig({ argv, env, hasLocalLogin = () => false }) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { only: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'no-verify': { type: 'boolean' }, 'allow-branch': { type: 'boolean' }, help: { type: 'boolean' } } }));
  } catch (err) {
    return { usage: err.message.split('. To specify')[0] };
  }
  if (values.help) return { help: true };
  if (values.only !== undefined && !ORDER.includes(values.only)) return { usage: `--only must be api or web, got "${values.only}".` };
  const targets = values.only ? [values.only] : ORDER;

  const token = (env.VERCEL_TOKEN ?? '').trim() || undefined;
  const inCi = truthy(env.CI) || env.GITHUB_ACTIONS === 'true';
  const need = ['VERCEL_ORG_ID', ...targets.map((t) => PROJECTS[t].idVar)];
  const missing = need.filter((name) => !(env[name] ?? '').trim());
  // A token is required in CI. On your own machine the Vercel CLI's own login will do.
  if (!token && (inCi || !hasLocalLogin())) missing.unshift('VERCEL_TOKEN');
  if (missing.length) return { missing };

  const storeUrl = (env.LIVE_STORE_URL ?? '').trim() || DEFAULT_STORE_URL;
  const parsed = parseOrigin(storeUrl);
  if (parsed.error) return { usage: `LIVE_STORE_URL: ${parsed.error}` };
  return {
    config: {
      targets,
      dryRun: Boolean(values['dry-run']),
      verify: !values['no-verify'],
      allowBranch: Boolean(values['allow-branch']),
      token,
      orgId: env.VERCEL_ORG_ID.trim(),
      ids: Object.fromEntries(targets.map((t) => [t, env[PROJECTS[t].idVar].trim()])),
      storeUrl: parsed.url.origin,
    },
  };
}

/** One step per project, in deploy order: what to run, and the environment the child gets besides the parent's. */
export function buildPlan(config) {
  return config.targets.map((key) => ({
    key,
    name: PROJECTS[key].name,
    dir: PROJECTS[key].dir,
    projectId: config.ids[key],
    args: ['deploy', '--prod', '--yes', ...(config.token ? ['--token', config.token] : [])],
    env: { VERCEL_ORG_ID: config.orgId, VERCEL_PROJECT_ID: config.ids[key] },
  }));
}

const commandLine = (step, redact) => `VERCEL_PROJECT_ID=${step.projectId} ${VERCEL_CLI_COMMAND} ${step.args.map((a) => redact(a)).join(' ')}`;

/** The commands that undo a deploy, for the projects that were deployed. `--token "$VERCEL_TOKEN"` stands in for the token. */
export function rollbackBlock(config, deployed) {
  const auth = config.token ? ' --token "$VERCEL_TOKEN"' : '';
  const lines = ['Roll back (nothing was rolled back for you). From the repository root; the rollback command needs the production deployment before this one:'];
  for (const step of [...deployed].reverse()) {
    const prefix = `VERCEL_ORG_ID=${config.orgId} VERCEL_PROJECT_ID=${step.projectId} ${VERCEL_CLI_COMMAND}`;
    lines.push(
      `  ${step.name}${step.url ? ` (this deploy: ${step.url})` : ''}`,
      `    find it:   ${prefix} list --environment production --status READY${auth}`,
      `    roll back: ${prefix} rollback <previous-deployment-url>${auth}`,
    );
  }
  lines.push('  Or in the Vercel dashboard: open the project, Deployments, the previous production deployment, then Promote.');
  return lines;
}

// ---- The real thing: git, tar, the Vercel CLI. The tests replace these. ----------------------------------------------

/**
 * The installed Vercel CLI: `{ entry, version }`, or `{ error, fix }` when it is not installed or is not the pinned
 * version. The entry is the package's own bin script, run with this Node, so no shell and no PATH lookup are involved.
 */
export function findVercelCli(root) {
  const pkgDir = join(root, VERCEL_CLI_DIR, 'node_modules', 'vercel');
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  } catch {
    return { error: `The Vercel CLI is not installed in ${VERCEL_CLI_DIR}.`, fix: `Run ${VERCEL_CLI_INSTALL} (it installs vercel@${VERCEL_CLI_VERSION} from the lockfile), then deploy again.` };
  }
  if (pkg.version !== VERCEL_CLI_VERSION) {
    return { error: `${VERCEL_CLI_DIR} has vercel@${pkg.version} installed, but the lockfile pins ${VERCEL_CLI_VERSION}.`, fix: `Run ${VERCEL_CLI_INSTALL} to install the pinned version, then deploy again.` };
  }
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.vercel;
  const entry = bin && join(pkgDir, bin);
  if (!entry || !existsSync(entry)) return { error: `The Vercel CLI in ${VERCEL_CLI_DIR} is incomplete (no ${bin ?? 'bin'}).`, fix: `Run ${VERCEL_CLI_INSTALL} again.` };
  return { entry, version: pkg.version };
}

function gitInfo(root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  return { branch: git('branch', '--show-current'), sha: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain').length > 0 };
}

/** `git archive HEAD` into a fresh temporary directory: exactly the committed files. */
async function exportSource(root) {
  const base = mkdtempSync(join(tmpdir(), 'deploy-driftbean-'));
  const dir = join(base, 'src');
  const tar = join(base, 'src.tar');
  execFileSync('git', ['archive', '--format=tar', '-o', tar, 'HEAD'], { cwd: root });
  mkdirSync(dir);
  execFileSync('tar', ['-xf', tar, '-C', dir]);
  return { dir, cleanup: async () => rmSync(base, { recursive: true, force: true }) };
}

/** Whether the Vercel CLI has a login on this machine. Looks for its auth file; never reads it. */
function hasLocalLogin(env = process.env) {
  const home = homedir();
  return [
    env.XDG_DATA_HOME && join(env.XDG_DATA_HOME, 'com.vercel.cli', 'auth.json'),
    join(home, '.local', 'share', 'com.vercel.cli', 'auth.json'),
    join(home, 'Library', 'Application Support', 'com.vercel.cli', 'auth.json'),
    env.APPDATA && join(env.APPDATA, 'com.vercel.cli', 'Data', 'auth.json'),
  ].filter(Boolean).some((file) => existsSync(file));
}

/** Runs the installed CLI and streams its output, line by line, through the redactor. Resolves `{ code, stdout }`; never rejects. */
function spawnCli(cli, args, { cwd, env, redact, stdout, stderr }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli.entry, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let collected = '';
    const pump = (stream, sink, keep) => {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        if (keep) collected += chunk;
        const lines = (pending + chunk).split('\n');
        pending = lines.pop();
        for (const line of lines) sink.write(`  ${redact(line)}\n`);
      });
      stream.on('end', () => pending && sink.write(`  ${redact(pending)}\n`));
    };
    pump(child.stdout, stdout, true);
    pump(child.stderr, stderr, false);
    child.on('error', (err) => resolve({ code: 127, stdout: '', error: redact(err.message) }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout: collected }));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- The command -----------------------------------------------------------------------------------------------------

export async function run({ argv, env, root, stdout = process.stdout, stderr = process.stderr, deps = {} }) {
  const d = {
    git: () => gitInfo(root),
    exportSource: () => exportSource(root),
    vercelCli: () => findVercelCli(root),
    vercel: spawnCli,
    checkLive,
    sleep,
    now: () => Date.now(),
    hasLocalLogin: () => hasLocalLogin(env),
    ...deps,
  };
  const out = (text = '') => stdout.write(`${text}\n`);
  const err = (text) => stderr.write(`${text}\n`);

  const resolved = resolveConfig({ argv, env, hasLocalLogin: d.hasLocalLogin });
  if (resolved.help) {
    out(HELP);
    return 0;
  }
  if (resolved.usage) {
    err(`${resolved.usage}\nFIX: Run node scripts/deploy.mjs --help.`);
    return 2;
  }
  if (resolved.missing) {
    err('Cannot deploy: missing configuration.');
    for (const name of resolved.missing) err(`  ${name}: ${VARIABLES[name]}`);
    err(`FIX: Set ${resolved.missing.length === 1 ? 'it' : 'them'} (see ${SETUP_DOC}). In GitHub, secrets and variables are in Settings, then Secrets and variables, then Actions.`);
    return 2;
  }
  const { config } = resolved;
  const redact = makeRedactor(config.token);

  let git;
  try {
    git = d.git();
  } catch {
    err('Cannot deploy: this is not a git checkout (the deploy uploads the committed files).\nFIX: Run it from a clone of the repository.');
    return 2;
  }
  if (git.branch !== 'main' && !config.allowBranch) {
    err(`Refusing to deploy ${git.branch ? `the branch ${git.branch}` : 'a detached HEAD'} to production.\nFIX: Check out main, or pass --allow-branch if you mean it.`);
    return 2;
  }

  const plan = buildPlan(config);
  const short = git.sha.slice(0, 7);
  const cli = d.vercelCli();
  out(`Drift Bean Demo deploy${config.dryRun ? ' (dry run: nothing will run)' : ''}`);
  out(`  Commit:     ${short} on ${git.branch || 'a detached HEAD'}, exported with git archive`);
  out(`  Vercel CLI: vercel@${VERCEL_CLI_VERSION} from ${VERCEL_CLI_DIR} (${cli.error ? `not installed yet: ${VERCEL_CLI_INSTALL}` : 'installed from the lockfile'})`);
  out(`  Team:       VERCEL_ORG_ID=${config.orgId}`);
  out(`  Auth:       ${config.token ? 'VERCEL_TOKEN (shown as ***)' : "the Vercel CLI's own login"}`);
  out(`  Verify:     ${config.verify ? `${config.storeUrl} with check:live, retrying for up to ${VERIFY_WINDOW_MS / 1000} s` : 'skipped (--no-verify)'}`);
  out();
  plan.forEach((step, i) => {
    out(`  ${i + 1}. ${step.name} (${step.dir}, the project's Root Directory)`);
    out(`       ${commandLine(step, redact)}`);
  });
  out();
  if (git.dirty) out('Note: uncommitted changes are not deployed, only the commit is.\n');
  if (config.dryRun) {
    out('Dry run: nothing was deployed.');
    return 0;
  }
  if (cli.error) {
    err(`Cannot deploy: ${cli.error}\nFIX: ${cli.fix}`);
    return 2;
  }

  const summary = [`### Deploy of \`${short}\``, ''];
  const writeSummary = () => {
    if (!env.GITHUB_STEP_SUMMARY) return;
    try {
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${redact(summary.join('\n'))}\n`);
    } catch {
      /* the summary is a courtesy */
    }
  };
  const finish = (code) => {
    writeSummary();
    return code;
  };

  // What was already failing, so a failure the deploy did not cause can be told apart.
  let before = new Set();
  if (config.verify) {
    try {
      const report = await d.checkLive({ storeUrl: config.storeUrl, timeout: CHECK_TIMEOUT_MS });
      before = new Set(report.checks.filter((c) => c.status === 'fail').map((c) => c.id));
      out(before.size ? `Live check before the deploy: ${before.size} ${before.size === 1 ? 'error' : 'errors'} already (${[...before].join(', ')}).` : 'Live check before the deploy: passes.');
      out();
    } catch {
      out('Live check before the deploy: could not run.\n');
    }
  }

  const source = await d.exportSource();
  const deployed = [];
  try {
    for (const step of plan) {
      out(`▲ Deploying the ${step.name}...`);
      const result = await d.vercel(cli, step.args, { cwd: source.dir, env: { ...env, ...step.env }, redact, stdout, stderr });
      if (result.code !== 0) {
        err(`\n✗ The ${step.name} deploy failed (exit ${result.code}).${result.error ? ` ${redact(result.error)}` : ''}`);
        const later = plan.slice(plan.indexOf(step) + 1).map((s) => s.name);
        err(`FIX: Read the Vercel output above.${later.length ? ` The ${later.join(' and ')} was not deployed.` : ''}`);
        summary.push(`- **${step.name}: deploy failed** (exit ${result.code})`);
        for (const s of deployed) summary.push(`- ${s.name}: deployed ${s.url ?? ''}`.trimEnd());
        if (deployed.length) {
          out();
          for (const line of rollbackBlock(config, deployed)) out(line);
        }
        return finish(1);
      }
      const url = [...String(result.stdout ?? '').matchAll(/https:\/\/\S+/g)].map((m) => m[0]).pop();
      deployed.push({ ...step, url });
      out(`✓ ${step.name} deployed${url ? `: ${url}` : ''}\n`);
      summary.push(`- ${step.name}: deployed${url ? ` ${url}` : ''}`);
    }
  } finally {
    await source.cleanup();
  }

  if (!config.verify) {
    out('Deployed. The live check was skipped (--no-verify).');
    summary.push('- Live check: skipped');
    return finish(0);
  }

  out(`Verifying ${config.storeUrl}...`);
  const started = d.now();
  // Production is deployed by now, so a live check that throws must not end the run without the rollback block: it
  // counts as a failed attempt, and as a failed verification if it is the last one.
  let report;
  let crash;
  for (let attempt = 1; ; attempt++) {
    try {
      report = await d.checkLive({ storeUrl: config.storeUrl, timeout: CHECK_TIMEOUT_MS });
      crash = undefined;
    } catch (error) {
      report = undefined;
      crash = redact(oneLine(error?.message ?? String(error)));
    }
    if (report?.ok) break;
    if (d.now() - started >= VERIFY_WINDOW_MS) break;
    const ids = report ? report.checks.filter((c) => c.status === 'fail').map((c) => c.id) : [];
    out(`  attempt ${attempt}: ${report ? `${ids.length} ${ids.length === 1 ? 'error' : 'errors'} (${ids.join(', ')})` : `the live check could not run (${crash})`}; checking again in ${VERIFY_INTERVAL_MS / 1000} s`);
    await d.sleep(VERIFY_INTERVAL_MS);
  }

  if (!report) {
    out(`\n✗ The live check could not run after ${VERIFY_WINDOW_MS / 1000} s: ${crash}`);
    out('That counts as a failed verification: the deploy is live but unverified.\n');
    out('Check the site by hand (npm run check:live -- <store-url>), and roll back if it is broken.');
    out();
    for (const line of rollbackBlock(config, deployed)) out(line);
    summary.push(`- Live check of ${config.storeUrl}: **could not run** (${crash}), so the deploy is unverified`);
    summary.push('', ...rollbackBlock(config, deployed).map((l) => `    ${l}`));
    return finish(1);
  }

  if (report.ok) {
    const warned = report.checks.filter((c) => c.status === 'warn').map((c) => c.id);
    out(`✓ Live check passed: ${report.summary.passed} checks${warned.length ? `, ${warned.length} ${warned.length === 1 ? 'warning' : 'warnings'} (${warned.join(', ')})` : ''}.`);
    summary.push(`- Live check of ${config.storeUrl}: **passed** (${report.summary.passed} checks${warned.length ? `, warnings: ${warned.join(', ')}` : ''})`);
    return finish(0);
  }

  const failed = report.checks.filter((c) => c.status === 'fail');
  out(`\n✗ The live check still fails after ${VERIFY_WINDOW_MS / 1000} s.\n`);
  out(renderTable(report));
  out();
  out(`Failing: ${failed.map((c) => `${c.id}${before.has(c.id) ? ' (already failing before this deploy)' : ' (new)'}`).join(', ')}`);
  if (failed.every((c) => before.has(c.id))) out('Every failure was there before this deploy, so a rollback will not fix it.');
  out();
  for (const line of rollbackBlock(config, deployed)) out(line);
  summary.push(`- Live check of ${config.storeUrl}: **failed**`);
  for (const c of failed) summary.push(`  - \`${c.id}\`${before.has(c.id) ? ' (already failing before this deploy)' : ''}: ${c.message}`, `    - How to fix: ${c.fix}`);
  summary.push('', ...rollbackBlock(config, deployed).map((l) => `    ${l}`));
  return finish(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run({ argv: process.argv.slice(2), env: process.env, root: join(here, '..') });
}
