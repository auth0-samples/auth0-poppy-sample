// Tests for scripts/check-poppy-examples.mjs: catches Poppy 1.0 schema drift (such as object-valued auth.scopes)
// before it reaches a deployed storefront.
//
//   node --test scripts/test/check-poppy-examples.test.mjs

import assert from 'node:assert/strict';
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
  test('every committed poppy.example.json passes Poppy 1.0 validation', () => {
    const failures = checkFiles(DEFAULT_FILES.map((file) => join(ROOT, file)));
    assert.deepEqual(failures, []);
  });

  test('a valid Poppy 1.0 document has no problems', () => {
    assert.deepEqual(validatePoppyDocument(validDoc()), []);
  });

  test('rejects object-valued auth.scopes (the shape that breaks auth0 poppy doctor D1)', () => {
    const doc = validDoc();
    doc.auth.scopes['orders:read'] = { description: 'See your orders', hints: { changes: 'none', personal_data: true } };
    const problems = validatePoppyDocument(doc);
    assert.ok(problems.some((p) => /auth\.scopes\.orders:read must be a non-empty string/.test(p)));
  });

  test('rejects missing or invalid auth.scope_hints entries and unknown scopes', () => {
    const doc = validDoc();
    doc.auth.scope_hints['orders:read'] = { changes: 'unknown', personal_data: 'yes' };
    doc.auth.scope_hints['ghost:scope'] = { changes: 'none', personal_data: false };
    delete doc.auth.scope_hints['poppy:browser-sign-in'];
    const problems = validatePoppyDocument(doc);
    assert.ok(problems.some((p) => /orders:read\.changes/.test(p)));
    assert.ok(problems.some((p) => /orders:read\.personal_data/.test(p)));
    assert.ok(problems.some((p) => /poppy:browser-sign-in is missing/.test(p)));
    assert.ok(problems.some((p) => /ghost:scope is not listed in auth\.scopes/.test(p)));
  });
});
