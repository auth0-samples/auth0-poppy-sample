// Tests for scripts/live-check-report.mjs, which turns a check-live report into the Markdown of a step summary and of
// the alert issue.
//
//   node --test scripts/test/

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHECKS } from '../check-live.mjs';
import { readReport, renderMarkdown } from '../live-check-report.mjs';

const SCRIPT = fileURLToPath(new URL('../live-check-report.mjs', import.meta.url));
const RUN = 'https://github.com/example/repo/actions/runs/42';

function report(failing = [], warning = []) {
  const checks = CHECKS.map((c) => {
    if (failing.includes(c.id)) return { ...c, status: 'fail', severity: 'error', message: `${c.id} | is broken`, fix: `Fix ${c.id}.` };
    if (warning.includes(c.id)) return { ...c, status: 'warn', severity: 'warning', message: `${c.id} is odd`, fix: `Look at ${c.id}.` };
    return { ...c, status: 'pass', message: `${c.id} is fine` };
  });
  const failed = failing.length;
  return { ok: failed === 0, store_url: 'https://shop.example.com', api_url: 'https://api.example.com', issuer: 'https://auth.example.com/', checked_at: '2026-12-01T06:30:00.000Z', summary: { passed: checks.length - failed - warning.length, warnings: warning.length, failed, skipped: 0 }, checks };
}

describe('renderMarkdown', () => {
  test('a failing report lists each failure with its fix hint and a link to the run', () => {
    const md = renderMarkdown(report(['dns.issuer', 'login.redirect'], ['poppy.head']), { runUrl: RUN });
    assert.match(md, /^### Live check failed: 2 errors, 1 warning/);
    assert.ok(md.includes(`[workflow run](${RUN})`));
    assert.match(md, /\*\*✗ `dns\.issuer`\*\* \(error\)/);
    assert.match(md, /How to fix:\*\* Fix dns\.issuer\./);
    assert.match(md, /\*\*! `poppy\.head`\*\* \(warning\)/);
    assert.match(md, /Fix login\.redirect\./);
  });

  test('the table escapes a pipe so a message cannot break it', () => {
    const md = renderMarkdown(report(['dns.issuer']));
    assert.match(md, /\| ✗ \| `dns\.issuer` \| dns\.issuer \\\| is broken \|/);
  });

  test('a passing report says so and lists no problems', () => {
    const md = renderMarkdown(report());
    assert.match(md, /^### Live check passed\n/);
    assert.doesNotMatch(md, /What is wrong/);
  });

  test('a report that is only an error (a usage error or a crash) says the check did not run', () => {
    const md = renderMarkdown({ ok: false, error: 'The check itself failed: boom', checks: [] }, { runUrl: RUN });
    assert.match(md, /^### Live check did not run/);
    assert.match(md, /boom/);
  });
});

describe('readReport', () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-report-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('reads JSON; a missing, empty or truncated file is a report that says the check did not finish', () => {
    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify(report()));
    assert.equal(readReport(good).ok, true);
    const empty = join(dir, 'empty.json');
    writeFileSync(empty, '');
    assert.match(readReport(empty).error, /wrote no report/);
    const cut = join(dir, 'cut.json');
    writeFileSync(cut, '{"ok": tr');
    assert.equal(readReport(cut).ok, false);
    assert.match(readReport(join(dir, 'missing.json')).error, /does not exist/);
  });

  test('the command prints Markdown and exits 0 for ok, 1 for not ok, 2 for bad usage', () => {
    const ok = join(dir, 'ok.json');
    const bad = join(dir, 'bad.json');
    writeFileSync(ok, JSON.stringify(report()));
    writeFileSync(bad, JSON.stringify(report(['api.health'])));
    const good = spawnSync(process.execPath, [SCRIPT, ok, '--run-url', RUN], { encoding: 'utf8' });
    assert.equal(good.status, 0);
    assert.match(good.stdout, /Live check passed/);
    const failed = spawnSync(process.execPath, [SCRIPT, bad], { encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /api\.health/);
    assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status, 2);
  });
});
