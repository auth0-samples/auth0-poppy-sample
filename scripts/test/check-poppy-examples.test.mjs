// Tests for scripts/check-poppy-examples.mjs: catches Poppy 1.0 schema drift (such as object-valued auth.scopes)
// before it reaches a deployed storefront.
//
//   node --test scripts/test/check-poppy-examples.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkFiles, DEFAULT_FILES, validatePoppyDocument } from '../check-poppy-examples.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

const validDoc = () => ({
  protocol_version: '1.0',
  organization: { name: 'Shop', domain: 'shop.example' },
  auth: {
    issuer: 'https://auth.shop.example/',
    scopes: {
      'orders:read': 'See your orders',
      'poppy:browser-sign-in': 'Use the website on your behalf',
    },
    scope_hints: {
      'orders:read': { changes: 'none', personal_data: true },
      'poppy:browser-sign-in': { changes: 'none', personal_data: false },
    },
  },
  apis: [{ type: 'openapi', url: 'https://api.shop.example/openapi.json', description: 'Orders' }],
  web: { browser_session_endpoint: 'https://auth.shop.example/poppy/CLIENT/browser-session', unscoped: false },
});

describe('check-poppy-examples', () => {
  test('every committed poppy.example.json passes Poppy 1.0 validation and includes hints for every scope', () => {
    const paths = DEFAULT_FILES.map((file) => join(ROOT, file));
    const failures = checkFiles(paths);
    assert.deepEqual(failures, []);
    for (const file of paths) {
      const doc = JSON.parse(readFileSync(file, 'utf8'));
      for (const scope of Object.keys(doc.auth.scopes)) {
        assert.ok(doc.auth.scope_hints?.[scope], `${file} is missing auth.scope_hints.${scope}`);
      }
    }
  });

  test('a valid Poppy 1.0 document has no problems, with or without optional auth.scope_hints', () => {
    assert.deepEqual(validatePoppyDocument(validDoc()), []);
    const withoutHints = validDoc();
    delete withoutHints.auth.scope_hints;
    assert.deepEqual(validatePoppyDocument(withoutHints), []);
    const partialHints = validDoc();
    delete partialHints.auth.scope_hints['poppy:browser-sign-in'];
    assert.deepEqual(validatePoppyDocument(partialHints), []);
  });

  test('rejects object-valued auth.scopes (the shape that breaks auth0 poppy doctor D1)', () => {
    const doc = validDoc();
    doc.auth.scopes['orders:read'] = { description: 'See your orders', hints: { changes: 'none', personal_data: true } };
    const problems = validatePoppyDocument(doc);
    assert.ok(problems.some((p) => /auth\.scopes\.orders:read must be a non-empty string/.test(p)));
  });

  test('rejects invalid auth.scope_hints entries and unknown scopes', () => {
    const doc = validDoc();
    doc.auth.scope_hints['orders:read'] = { changes: 'unknown', personal_data: 'yes' };
    doc.auth.scope_hints['ghost:scope'] = { changes: 'none', personal_data: false };
    const problems = validatePoppyDocument(doc);
    assert.ok(problems.some((p) => /orders:read\.changes/.test(p)));
    assert.ok(problems.some((p) => /orders:read\.personal_data/.test(p)));
    assert.ok(problems.some((p) => /ghost:scope is not listed in auth\.scopes/.test(p)));
  });
});
