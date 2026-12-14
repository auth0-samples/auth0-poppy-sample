import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import express from 'express';
import { readAgentDetectionConfig } from '../src/agent-detection.js';
import { createApp } from '../src/app.js';
import { loadPoppyConfig } from '../src/poppy-config.js';
import * as views from '../src/views.js';

function testAuth0Options() {
  const dir = mkdtempSync(join(tmpdir(), 'driftbean-aad-'));
  try {
    const file = join(dir, 'poppy.json');
    writeFileSync(
      file,
      readFileSync(new URL('../poppy.example.json', import.meta.url), 'utf8')
        .replaceAll('YOUR_TENANT_DOMAIN', 'example.us.auth0.com')
        .replaceAll('YOUR_WEB_APP_CLIENT_ID', 'test-client-id')
    );
    return {
      domain: 'example.us.auth0.com',
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      appBaseUrl: 'http://localhost:3000',
      sessionSecret: 'test-session-secret-at-least-32-characters-long',
      audience: 'http://localhost:4000',
      poppy: { config: loadPoppyConfig({ file, env: { APP_BASE_URL: 'http://localhost:3000' } }) },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const VALID_URL = 'https://detect.example.com/v1/a-abc123.js';
const VALID_KEY = 'aad_pk_TestKey12345678';
const VALID_SRI = 'sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

describe('readAgentDetectionConfig', () => {
  test('returns null silently when unset', () => {
    assert.equal(readAgentDetectionConfig({}), null);
  });

  test('returns validated config when required and optional vars are valid', () => {
    assert.deepEqual(
      readAgentDetectionConfig({
        AUTH0_AGENT_DETECTION_SCRIPT_URL: VALID_URL,
        AUTH0_AGENT_DETECTION_PUBLIC_KEY: VALID_KEY,
        AUTH0_AGENT_DETECTION_SRI: VALID_SRI,
        AUTH0_AGENT_DETECTION_BLOCK_TARGET: '#auth0-login-widget',
      }),
      {
        scriptUrl: VALID_URL,
        publicKey: VALID_KEY,
        sri: VALID_SRI,
        blockTarget: '#auth0-login-widget',
      }
    );
  });

  test('allows localhost http only outside production', () => {
    const dev = readAgentDetectionConfig({
      NODE_ENV: 'development',
      AUTH0_AGENT_DETECTION_SCRIPT_URL: 'http://localhost:8787/v1/a-dev.js',
      AUTH0_AGENT_DETECTION_PUBLIC_KEY: VALID_KEY,
    });
    assert.equal(dev?.scriptUrl, 'http://localhost:8787/v1/a-dev.js');

    const prod = readAgentDetectionConfig({
      NODE_ENV: 'production',
      AUTH0_AGENT_DETECTION_SCRIPT_URL: 'http://localhost:8787/v1/a-dev.js',
      AUTH0_AGENT_DETECTION_PUBLIC_KEY: VALID_KEY,
    });
    assert.equal(prod, null);
  });

  test('fails closed on partial or malformed inputs', () => {
    const invalidCases = [
      { AUTH0_AGENT_DETECTION_SCRIPT_URL: VALID_URL },
      { AUTH0_AGENT_DETECTION_PUBLIC_KEY: VALID_KEY },
      { AUTH0_AGENT_DETECTION_SCRIPT_URL: 'javascript:alert(1)', AUTH0_AGENT_DETECTION_PUBLIC_KEY: VALID_KEY },
      { AUTH0_AGENT_DETECTION_SCRIPT_URL: 'http://detect.example.com/v1/a.js', AUTH0_AGENT_DETECTION_PUBLIC_KEY: VALID_KEY },
      { AUTH0_AGENT_DETECTION_SCRIPT_URL: VALID_URL, AUTH0_AGENT_DETECTION_PUBLIC_KEY: 'invalid_key' },
      { AUTH0_AGENT_DETECTION_SCRIPT_URL: VALID_URL, AUTH0_AGENT_DETECTION_PUBLIC_KEY: VALID_KEY, AUTH0_AGENT_DETECTION_SRI: 'md5-abc' },
      {
        AUTH0_AGENT_DETECTION_SCRIPT_URL: VALID_URL,
        AUTH0_AGENT_DETECTION_PUBLIC_KEY: VALID_KEY,
        AUTH0_AGENT_DETECTION_BLOCK_TARGET: '"><script>',
      },
    ];
    for (const env of invalidCases) {
      assert.equal(readAgentDetectionConfig(env), null, JSON.stringify(env));
    }
  });
});

describe('Express storefront Agent Detection rendering', () => {
  let stub;
  before(async () => {
    const api = express();
    api.get('/products', (_req, res) => res.json({ products: [] }));
    stub = await new Promise((resolve) => {
      const server = api.listen(0, () => resolve(server));
    });
  });
  after(() => stub.close());

  test('omits script tags when unconfigured', () => {
    const html = views.layout({ body: '', caller: { kind: 'anonymous' } });
    assert.doesNotMatch(html, /data-key=/);
    assert.doesNotMatch(html, /aad:result/);
  });

  test('renders pinned SRI script, block target, and GA listener on / and /checkout when configured', async () => {
    const agentDetection = {
      scriptUrl: VALID_URL,
      publicKey: VALID_KEY,
      sri: VALID_SRI,
      blockTarget: '#auth0-login-widget',
    };
    const app = createApp({
      auth0: testAuth0Options(),
      cartsApiUrl: `http://127.0.0.1:${stub.address().port}`,
      agentDetection,
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      for (const path of ['/', '/checkout']) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 200);
        const body = await res.text();
        assert.match(
          body,
          /<script async src="https:\/\/detect\.example\.com\/v1\/a-abc123\.js" data-key="aad_pk_TestKey12345678" integrity="sha384-A{64}" crossorigin="anonymous" data-block-target="#auth0-login-widget"><\/script>/
        );
        assert.match(body, /window\.addEventListener\('aad:result'/);
        assert.match(body, /window\.gtag\('event','agent_detection'/);
      }
    } finally {
      server.close();
    }
  });
});
