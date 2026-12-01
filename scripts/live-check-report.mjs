#!/usr/bin/env node
// Turns the JSON report of scripts/check-live.mjs into Markdown, for the step summary and the alert issue of
// .github/workflows/live-check.yml.
//
//   node scripts/live-check-report.mjs report.json [--run-url <url>]
//
// Prints the Markdown on stdout. A report that is missing, empty or not JSON (the check crashed before it could write
// one) is described as exactly that. Exit code: 0 the report says ok, 1 it does not, 2 bad usage.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const SYMBOL = { pass: '✓', warn: '!', fail: '✗', skip: '-' };
const cell = (text) => String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Reads a report file. Never throws: a missing or unreadable file comes back as `{ ok: false, error }`. */
export function readReport(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { ok: false, error: `${file} does not exist: the check did not run to the end.` };
  }
  try {
    const report = JSON.parse(text);
    if (report && typeof report === 'object') return report;
  } catch {
    /* fall through */
  }
  return { ok: false, error: 'The check wrote no report (it crashed or was cut off). The run log has the output.' };
}

/** The report as Markdown: the result, a table of every check, then what is wrong and how to fix it for each failure. */
export function renderMarkdown(report, { runUrl } = {}) {
  const run = runUrl ? ` ([workflow run](${runUrl}))` : '';
  if (report.error) return `### Live check did not run\n\n${report.error}${run}\n`;
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const failed = checks.filter((c) => c.status === 'fail');
  const warned = checks.filter((c) => c.status === 'warn');
  const s = report.summary ?? {};
  const lines = [];
  lines.push(`### ${report.ok ? 'Live check passed' : `Live check failed: ${failed.length} ${failed.length === 1 ? 'error' : 'errors'}`}${warned.length ? `, ${warned.length} ${warned.length === 1 ? 'warning' : 'warnings'}` : ''}`, '');
  lines.push(`**Store:** ${report.store_url}${report.api_url ? ` · **API:** ${report.api_url}` : ''}${report.issuer ? ` · **Issuer:** ${report.issuer}` : ''}`);
  lines.push(`**Checked:** ${report.checked_at ?? 'unknown'}${run}`, '');
  if (failed.length || warned.length) {
    lines.push('#### What is wrong', '');
    for (const c of [...failed, ...warned]) {
      lines.push(`- **${SYMBOL[c.status]} \`${c.id}\`** (${c.severity}): ${c.message}`, `  - **How to fix:** ${c.fix}`);
    }
    lines.push('');
  }
  lines.push('<details><summary>All checks</summary>', '', '| | Check | Result |', '|---|---|---|');
  for (const c of checks) lines.push(`| ${SYMBOL[c.status]} | \`${c.id}\` | ${cell(c.message)} |`);
  lines.push('', '</details>', '', `${s.passed ?? 0} passed, ${s.warnings ?? 0} warnings, ${s.failed ?? 0} failed, ${s.skipped ?? 0} skipped`, '');
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: { 'run-url': { type: 'string' } } });
  } catch (err) {
    console.error(`${err.message.split('. To specify')[0]}\nUsage: node scripts/live-check-report.mjs report.json [--run-url <url>]`);
    process.exit(2);
  }
  if (parsed.positionals.length !== 1) {
    console.error('Usage: node scripts/live-check-report.mjs report.json [--run-url <url>]');
    process.exit(2);
  }
  const report = readReport(parsed.positionals[0]);
  process.stdout.write(renderMarkdown(report, { runUrl: parsed.values['run-url'] }));
  process.exitCode = report.ok ? 0 : 1;
}
