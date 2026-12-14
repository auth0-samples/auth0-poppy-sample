import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const VALID_URL = 'https://detect.example.com/v1/a-abc123.js';
const VALID_KEY = 'aad_pk_TestKey12345678';
const VALID_SRI = 'sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

describe('apps/web/lib/agent-detection', () => {
  let mod;

  before(async (t) => {
    try {
      mod = await import('../../apps/web/lib/agent-detection.ts');
    } catch (error) {
      if (error && error.code === 'ERR_UNKNOWN_FILE_EXTENSION') {
        t.skip('Node <22.18 does not strip TypeScript types by default');
        return;
      }
      throw error;
    }
  });

  test('readAgentDetectionConfig returns null when unset and validates optional fields', () => {
    assert.equal(mod.readAgentDetectionConfig({}), null);
    assert.deepEqual(
      mod.readAgentDetectionConfig({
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

  test('readAgentDetectionConfig fails closed on invalid or partial input', () => {
    assert.equal(mod.readAgentDetectionConfig({ AUTH0_AGENT_DETECTION_SCRIPT_URL: VALID_URL }), null);
    assert.equal(
      mod.readAgentDetectionConfig({
        NODE_ENV: 'production',
        AUTH0_AGENT_DETECTION_SCRIPT_URL: 'http://localhost:8787/v1/a.js',
        AUTH0_AGENT_DETECTION_PUBLIC_KEY: VALID_KEY,
      }),
      null
    );
    assert.equal(
      mod.readAgentDetectionConfig({
        AUTH0_AGENT_DETECTION_SCRIPT_URL: VALID_URL,
        AUTH0_AGENT_DETECTION_PUBLIC_KEY: 'bad-key',
      }),
      null
    );
    assert.equal(
      mod.readAgentDetectionConfig({
        AUTH0_AGENT_DETECTION_SCRIPT_URL: VALID_URL,
        AUTH0_AGENT_DETECTION_PUBLIC_KEY: VALID_KEY,
        AUTH0_AGENT_DETECTION_SRI: 'invalid-sri',
      }),
      null
    );
  });

  test('sanitizeVerdict strips server tokens (vt, vj) and normalizes unknown actions', () => {
    const verdict = mod.sanitizeVerdict({
      eventId: 'evt_12345678',
      category: 'ai_agent',
      agent: { key: 'openai-chatgpt', name: 'ChatGPT Agent', confidence: 'high' },
      action: 'block',
      message: { title: 'Blocked', body: 'Checkout is blocked for unverified agents.' },
      vt: 'secret-verdict-token',
      vj: 'secret-signed-jws',
    });

    assert.deepEqual(verdict, {
      eventId: 'evt_12345678',
      category: 'ai_agent',
      agent: { key: 'openai-chatgpt', name: 'ChatGPT Agent', confidence: 'high' },
      action: 'block',
      message: { title: 'Blocked', body: 'Checkout is blocked for unverified agents.' },
    });
    assert.equal('vt' in verdict, false);
    assert.equal('vj' in verdict, false);
    assert.equal(mod.sanitizeVerdict(null), null);
    assert.equal(mod.sanitizeVerdict({ eventId: 'evt_1' }), null);
  });

  test('toAnalyticsPayload produces non-PII gtag parameters', () => {
    assert.deepEqual(
      mod.toAnalyticsPayload({
        eventId: 'evt_12345678',
        category: 'ai_agent',
        agent: { key: 'openai-chatgpt', name: 'ChatGPT Agent', confidence: 'high' },
        action: 'block',
        message: null,
      }),
      {
        category: 'ai_agent',
        agent_key: 'openai-chatgpt',
        confidence: 'high',
        action: 'block',
        event_id: 'evt_12345678',
      }
    );

    assert.deepEqual(
      mod.toAnalyticsPayload({
        eventId: 'evt_human',
        category: 'human',
        agent: null,
        action: 'allow',
        message: null,
      }),
      {
        category: 'human',
        agent_key: 'unknown',
        confidence: 'none',
        action: 'allow',
        event_id: 'evt_human',
      }
    );
  });
});
