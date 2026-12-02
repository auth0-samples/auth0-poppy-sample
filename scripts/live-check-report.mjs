#!/usr/bin/env node
// Turns the JSON report of scripts/check-live.mjs into Markdown, for the step summary and the alert issue of
// .github/workflows/live-check.yml.
//
//   node scripts/live-check-report.mjs report.json [--run-url <url>]
//
// Prints the Markdown on stdout. A report that is missing, empty or not JSON (the check crashed before it could write
// one) is described as exactly that. Exit code: 0 the report says ok, 1 it does not, 2 bad usage.
//
// The report quotes what remote servers answered (redirect targets, error descriptions, header values), and this
// Markdown becomes a public GitHub issue. So every string from the report is made inert before it is written: each `@`
// gets a zero-width joiner after it (U+200D), so it can't mention a person or a team; each `#` before a digit gets one
// too, so it can't link an issue; the Markdown and HTML punctuation that makes links, images, tags and emphasis is
// backslash-escaped, so none survives (nor an HTML entity, so `&#64;` stays text); control characters and line breaks become spaces; and each string is cut to a fixed length.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const SYMBOL = { pass: '✓', warn: '!', fail: '✗', skip: '-' };
const STATUSES = new Set(Object.keys(SYMBOL));
const ZWJ = '\u200D';
/** The longest a quoted string may be, in characters, after which it is cut and ends with "…". */
export const MAX_TEXT = { message: 400, fix: 700, url: 200, error: 400 };

/**
 * Makes a string from the report safe to put in an issue: no mentions, no issue links, no Markdown or HTML, one line,
 * at most `max` characters. Bare URLs stay readable (GitHub may still autolink one, showing the URL itself as the text).
 */
export function inert(value, max = MAX_TEXT.message) {
  let text = String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
  const chars = [...text];
  if (chars.length > max) text = `${chars.slice(0, max - 1).join('').trimEnd()}…`;
  return text
    // [ ] ! stop links and images, < > stop tags, & stops entities (&#64; would spell an @ after the fact), | keeps tables
    // whole, ` * ~ stop code and emphasis. ( ) and _ are left alone: escaping them leaves a backslash in autolinked URLs.
    .replace(/[\\`*[\]<>!|~&]/g, '\\$&')
    .replace(/@/g, `@${ZWJ}`)
    .replace(/#(?=\d)/g, `#${ZWJ}`);
}

/** A check id or a severity as code: only the characters our own ids use. */
const code = (value) => `\`${String(value ?? '').replace(/[^a-z0-9.-]/gi, '').slice(0, 60) || '?'}\``;
const symbol = (status) => (STATUSES.has(status) ? SYMBOL[status] : '?');
const count = (n) => (Number.isInteger(n) ? n : 0);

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
  // The run URL is the workflow's own (github.server_url and the run id), not from the report.
  const run = runUrl && /^https:\/\/[\w.-]+\/[\w./-]+$/.test(runUrl) ? ` ([workflow run](${runUrl}))` : '';
  if (report.error) return `### Live check did not run\n\n${inert(report.error, MAX_TEXT.error)}${run}\n`;
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const failed = checks.filter((c) => c.status === 'fail');
  const warned = checks.filter((c) => c.status === 'warn');
  const s = report.summary ?? {};
  const lines = [];
  lines.push(`### ${report.ok === true ? 'Live check passed' : `Live check failed: ${failed.length} ${failed.length === 1 ? 'error' : 'errors'}`}${warned.length ? `, ${warned.length} ${warned.length === 1 ? 'warning' : 'warnings'}` : ''}`, '');
  lines.push(`**Store:** ${inert(report.store_url, MAX_TEXT.url)}${report.api_url ? ` · **API:** ${inert(report.api_url, MAX_TEXT.url)}` : ''}${report.issuer ? ` · **Issuer:** ${inert(report.issuer, MAX_TEXT.url)}` : ''}`);
  lines.push(`**Checked:** ${inert(report.checked_at ?? 'unknown', 40)}${run}`, '');
  if (failed.length || warned.length) {
    lines.push('#### What is wrong', '');
    for (const c of [...failed, ...warned]) {
      lines.push(`- **${symbol(c.status)} ${code(c.id)}** (${inert(c.severity, 10)}): ${inert(c.message, MAX_TEXT.message)}`, `  - **How to fix:** ${inert(c.fix, MAX_TEXT.fix)}`);
    }
    lines.push('');
  }
  lines.push('<details><summary>All checks</summary>', '', '| | Check | Result |', '|---|---|---|');
  for (const c of checks) lines.push(`| ${symbol(c.status)} | ${code(c.id)} | ${inert(c.message, MAX_TEXT.message)} |`);
  lines.push('', '</details>', '', `${count(s.passed)} passed, ${count(s.warnings)} warnings, ${count(s.failed)} failed, ${count(s.skipped)} skipped`, '');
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
