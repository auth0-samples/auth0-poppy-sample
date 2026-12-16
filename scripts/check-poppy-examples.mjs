#!/usr/bin/env node
// Checks that Poppy discovery documents (the committed examples, or any paths passed as arguments) match Poppy 1.0
// (§3.1, §4.7) and `auth0 poppy doctor` failure rules: string descriptions in `auth.scopes`, optional `auth.scope_hints`
// whose entries carry valid `changes` and boolean `personal_data`, valid issuer/endpoints, and valid `apis` entries.
// Missing scope hints are allowed (Poppy 1.0 treats hints as optional, and `auth0 poppy doctor` only warns on them).
//
// Usage: node scripts/check-poppy-examples.mjs [file ...]
// Exits 1 when any file fails validation.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEFAULT_FILES = ['apps/web/poppy.example.json', 'apps/web-express/poppy.example.json'];
export const VALID_CHANGES = new Set(['none', 'reversible', 'irreversible']);
export const VALID_API_TYPES = new Set(['openapi', 'mcp']);
export const BROWSER_SIGN_IN_SCOPE = 'poppy:browser-sign-in';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const isHttpsUrl = (value) => {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.host);
  } catch {
    return false;
  }
};

/** Validates a parsed Poppy 1.0 document and returns a list of problem messages (empty when valid). */
export function validatePoppyDocument(doc) {
  const problems = [];
  if (!isObject(doc)) return ['document must be a JSON object'];

  if (doc.protocol_version !== '1.0') {
    problems.push(`protocol_version must be "1.0", got ${JSON.stringify(doc.protocol_version)}`);
  }

  if (!isObject(doc.organization) || !nonEmptyString(doc.organization.name)) {
    problems.push('organization.name must be a non-empty string');
  }

  if (!isObject(doc.auth)) {
    problems.push('auth must be a JSON object');
  } else {
    if (!isHttpsUrl(doc.auth.issuer) || !doc.auth.issuer.endsWith('/')) {
      problems.push(`auth.issuer must be an https URL ending with "/", got ${JSON.stringify(doc.auth.issuer)}`);
    }

    if (!isObject(doc.auth.scopes) || Object.keys(doc.auth.scopes).length === 0) {
      problems.push('auth.scopes must be a non-empty object mapping each scope to a description string');
    } else {
      for (const [scope, description] of Object.entries(doc.auth.scopes)) {
        if (!nonEmptyString(description)) {
          problems.push(`auth.scopes.${scope} must be a non-empty string (put hints under auth.scope_hints), got ${typeof description}`);
        }
      }
      if (isObject(doc.web) && !doc.web.disabled && !(BROWSER_SIGN_IN_SCOPE in doc.auth.scopes)) {
        problems.push(`auth.scopes must include ${BROWSER_SIGN_IN_SCOPE} when web is enabled`);
      }
    }

    if (doc.auth.scope_hints !== undefined) {
      if (!isObject(doc.auth.scope_hints)) {
        problems.push('auth.scope_hints must be a JSON object when present');
      } else {
        for (const [scope, hint] of Object.entries(doc.auth.scope_hints)) {
          if (isObject(doc.auth.scopes) && !(scope in doc.auth.scopes)) {
            problems.push(`auth.scope_hints.${scope} is not listed in auth.scopes`);
          }
          if (!isObject(hint)) {
            problems.push(`auth.scope_hints.${scope} must be an object with changes and personal_data`);
            continue;
          }
          if (!VALID_CHANGES.has(hint.changes)) {
            problems.push(`auth.scope_hints.${scope}.changes must be one of none, reversible, irreversible; got ${JSON.stringify(hint.changes)}`);
          }
          if (typeof hint.personal_data !== 'boolean') {
            problems.push(`auth.scope_hints.${scope}.personal_data must be a boolean; got ${JSON.stringify(hint.personal_data)}`);
          }
        }
      }
    }
  }

  if (doc.apis !== undefined) {
    if (!Array.isArray(doc.apis)) {
      problems.push('apis must be an array');
    } else {
      for (const [index, api] of doc.apis.entries()) {
        if (!isObject(api)) {
          problems.push(`apis[${index}] must be an object`);
          continue;
        }
        if (!VALID_API_TYPES.has(api.type)) {
          problems.push(`apis[${index}].type must be openapi or mcp, got ${JSON.stringify(api.type)}`);
        }
        if (!isHttpsUrl(api.url)) {
          problems.push(`apis[${index}].url must be an https URL, got ${JSON.stringify(api.url)}`);
        }
        if (!nonEmptyString(api.description)) {
          problems.push(`apis[${index}].description must be a non-empty string`);
        }
      }
    }
  }

  if (doc.web !== undefined) {
    if (!isObject(doc.web)) {
      problems.push('web must be an object');
    } else {
      if (!isHttpsUrl(doc.web.browser_session_endpoint)) {
        problems.push(`web.browser_session_endpoint must be an https URL, got ${JSON.stringify(doc.web.browser_session_endpoint)}`);
      }
      if (doc.web.unscoped !== undefined && typeof doc.web.unscoped !== 'boolean') {
        problems.push(`web.unscoped must be a boolean, got ${JSON.stringify(doc.web.unscoped)}`);
      }
    }
  }

  return problems;
}

/** Reads and validates each file path. Returns an array of { file, problems } for files that failed. */
export function checkFiles(files = DEFAULT_FILES) {
  const failures = [];
  for (const file of files) {
    let doc;
    try {
      doc = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      failures.push({ file, problems: [`invalid JSON: ${error.message}`] });
      continue;
    }
    const problems = validatePoppyDocument(doc);
    if (problems.length) failures.push({ file, problems });
  }
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  const targets = files.length ? files : DEFAULT_FILES;
  const failures = checkFiles(targets);
  if (failures.length) {
    for (const { file, problems } of failures) {
      for (const problem of problems) console.error(`✗ ${file}: ${problem}`);
    }
    console.error('FIX: Match the Poppy 1.0 wire format (string descriptions in auth.scopes, hints in auth.scope_hints), or regenerate with auth0 poppy setup.');
    process.exit(1);
  }
  console.log(`✓ ${targets.length} Poppy discovery file(s) match Poppy 1.0: ${targets.join(', ')}`);
}
