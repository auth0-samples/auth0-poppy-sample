// Tests for scripts/check-live.mjs against tiny local HTTP servers standing in for a healthy store, its issuer (the Auth0
// tenant) and its API. Nothing here needs the internet: the one hostname that is not local ends in .invalid, which can
// never resolve.
//
//   node --test scripts/test/

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lookup as realLookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHECKS, checkLive, describeTlsError, evaluateCertificate, parseOrigin, registrableDomain, renderTable, run } from '../check-live.mjs';

const SCRIPT = fileURLToPath(new URL('../check-live.mjs', import.meta.url));
const TIMEOUT = 3000;
const ISSUER_DNS_FIX = "The Auth0 tenant or its custom domain is unreachable. Check the tenant's status and the custom domain's CNAME.";

const dnsError = (code) => Object.assign(new Error(`getaddrinfo ${code}`), { code });
/**
 * A resolver for the tests: every .invalid name is NXDOMAIN (as the real one answers, but without asking it, so the
 * tests don't depend on this machine's DNS), `script[hostname]` lists what each successive lookup does, and anything
 * else goes to the real resolver (only IP addresses reach it here). Records every lookup in `calls`.
 */
function resolver(script = {}) {
  const calls = [];
  const lookup = async (hostname, options) => {
    calls.push(hostname);
    const steps = script[hostname];
    if (steps) {
      const step = steps[Math.min(calls.filter((h) => h === hostname).length, steps.length) - 1];
      if (step === 'hang') return new Promise(() => {});
      if (step !== 'ok') throw dnsError(step);
      return [{ address: '192.0.2.1', family: 4 }];
    }
    if (hostname.endsWith('.invalid')) throw dnsError('ENOTFOUND');
    return realLookup(hostname, options);
  };
  return { lookup, calls, count: (hostname) => calls.filter((h) => h === hostname).length };
}

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

function listen(handler) {
  const server = createServer(handler);
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}` });
    }),
  );
}

function capture() {
  let text = '';
  return { write: (s) => (text += s), get text() { return text; } };
}

describe('check-live against local servers', () => {
  let store, issuer, api;
  let state;

  before(async () => {
    const at = (req) => req.url.split('?')[0];
    store = await listen((req, res) => {
      const path = at(req);
      if (path === '/.well-known/poppy.json') return state.poppyJson(req, res);
      if (path === '/.well-known/oauth-protected-resource') return state.resource(req, res);
      if (path === '/auth/login') return state.login(req, res);
      res.writeHead(404).end();
    });
    issuer = await listen((req, res) => {
      const path = at(req);
      if (path === '/.well-known/oauth-authorization-server') return state.metadata(req, res);
      if (path === '/.well-known/jwks.json') return state.jwks(req, res);
      if (path === '/authorize') return state.authorize(req, res);
      if (path === '/u/login') return state.loginPage(req, res);
      res.writeHead(404).end();
    });
    api = await listen((req, res) => {
      const path = at(req);
      if (path === '/health') return state.health(req, res);
      if (path === '/openapi.json') return state.openapi(req, res);
      if (path === '/orders') return state.orders(req, res);
      res.writeHead(404).end();
    });
  });
  after(() => {
    for (const s of [store, issuer, api]) s.server.close();
  });

  beforeEach(() => {
    // The issuer every document names. A test points it at a host that does not exist to make the tenant "disappear".
    state = { issuerOrigin: issuer.url };
    const issuerUrl = () => `${state.issuerOrigin}/`;
    state.poppyDoc = () => ({
      protocol_version: '1.0',
      organization: { name: 'Test Store', domain: store.host },
      auth: {
        issuer: issuerUrl(),
        scopes: { 'orders:read': 'See orders', 'poppy:browser-sign-in': 'Use the website' },
        scope_hints: {
          'orders:read': { changes: 'none', personal_data: true },
          'poppy:browser-sign-in': { changes: 'none', personal_data: false },
        },
      },
      apis: [{ type: 'openapi', url: `${api.url}/openapi.json`, description: 'Orders' }],
      web: { browser_session_endpoint: `${issuerUrl()}poppy/client123/browser-session`, unscoped: false },
    });
    state.poppyJson = (req, res) => json(res, 200, state.poppyDoc());
    state.resource = (req, res) => json(res, 200, { resource: store.url, authorization_servers: [issuerUrl()] });
    state.login = (req, res) => {
      const redirectUri = encodeURIComponent(`${store.url}/auth/callback`);
      res.writeHead(307, { location: `${state.issuerOrigin}/authorize?client_id=client123&redirect_uri=${redirectUri}&response_type=code`, 'set-cookie': 'tx=1; Path=/' }).end();
    };
    state.metadata = (req, res) =>
      json(res, 200, {
        issuer: issuerUrl(),
        protected_resources: [store.url],
        scopes_supported: ['openid', 'orders:read', 'poppy:browser-sign-in'],
        jwks_uri: `${issuer.url}/.well-known/jwks.json`,
      });
    state.jwks = (req, res) => json(res, 200, { keys: [{ kty: 'RSA', kid: 'k1' }] });
    state.authorize = (req, res) => res.writeHead(302, { location: '/u/login?state=abc', 'set-cookie': 'did=1; Path=/' }).end();
    state.loginPage = (req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>Log in</html>');
    };
    state.health = (req, res) => json(res, 200, { ok: true });
    state.openapi = (req, res) => json(res, 200, { openapi: '3.1.0' });
    state.orders = (req, res) => {
      if (req.headers['poppy-session']) return json(res, 400, { error: 'invalid_session', error_description: 'not a JWT' });
      res.writeHead(401, { 'www-authenticate': 'DPoP scope="orders:read", algs="ES256"' }).end();
    };
  });

  let slept;
  const check = ({ deps, ...extra } = {}) => {
    slept = [];
    return checkLive({ storeUrl: store.url, timeout: TIMEOUT, local: true, deps: { lookup: resolver().lookup, sleep: async (ms) => slept.push(ms), ...deps }, ...extra });
  };
  const byId = (report, id) => report.checks.find((c) => c.id === id);
  const failing = (report) => report.checks.filter((c) => c.status === 'fail').map((c) => c.id);

  test('a healthy store passes: no errors, no warnings', async () => {
    const report = await check();
    assert.equal(report.ok, true);
    assert.deepEqual(failing(report), []);
    assert.equal(report.summary.failed, 0);
    assert.equal(report.summary.warnings, 0);
    // Only what local mode cannot test is skipped: certificates and the same-site rule.
    assert.deepEqual(report.checks.filter((c) => c.status === 'skip').map((c) => c.id), ['tls.store', 'tls.issuer', 'tls.api', 'domain.same-site']);
    assert.equal(report.issuer, `${issuer.url}/`);
    assert.equal(report.api_url, api.url);
    assert.equal(byId(report, 'api.auth-challenge').message, 'GET /orders answers 401 with a DPoP challenge for orders:read');
  });

  test('the issuer host does not resolve: the incident', async () => {
    state.issuerOrigin = 'https://auth.store-down.invalid';
    const report = await check();
    const dns = byId(report, 'dns.issuer');
    assert.equal(dns.status, 'fail');
    assert.equal(dns.severity, 'error');
    assert.match(dns.message, /auth\.store-down\.invalid does not resolve/);
    assert.ok(dns.fix.startsWith("The Auth0 tenant or its custom domain is unreachable. Check the tenant's status and the custom domain's CNAME."));
    assert.equal(report.ok, false);
    // What needs the tenant is skipped, not reported as a second and third problem; the rest still passes.
    assert.equal(byId(report, 'issuer.metadata').status, 'skip');
    assert.equal(byId(report, 'login.authorize').status, 'skip');
    assert.equal(byId(report, 'api.health').status, 'pass');
    assert.equal(byId(report, 'poppy.reachable').status, 'pass');
    assert.deepEqual(failing(report), ['dns.issuer']);
  });

  test('protected_resources is null: real agents refuse the store at discovery', async () => {
    state.metadata = (req, res) => json(res, 200, { issuer: `${issuer.url}/`, protected_resources: null, scopes_supported: ['poppy:browser-sign-in'], jwks_uri: `${issuer.url}/.well-known/jwks.json` });
    const report = await check();
    const c = byId(report, 'issuer.protected-resources');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /real agents refuse the store at discovery/);
    assert.match(c.fix, /auth0 poppy setup/);
    assert.deepEqual(failing(report), ['issuer.protected-resources']);
  });

  test('protected_resources that omits the store names the origin it expected', async () => {
    state.metadata = (req, res) => json(res, 200, { issuer: `${issuer.url}/`, protected_resources: ['https://other.example.com'], scopes_supported: ['poppy:browser-sign-in'], jwks_uri: `${issuer.url}/.well-known/jwks.json` });
    const c = byId(await check(), 'issuer.protected-resources');
    assert.equal(c.status, 'fail');
    assert.ok(c.message.includes(store.url));
  });

  test('poppy.json redirects', async () => {
    state.poppyJson = (req, res) => res.writeHead(301, { location: 'https://www.example.com/.well-known/poppy.json' }).end();
    const report = await check();
    const c = byId(report, 'poppy.reachable');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /redirects \(301\) to https:\/\/www\.example\.com/);
    // Nothing that reads the document is run against a redirect.
    assert.equal(byId(report, 'poppy.protocol').status, 'skip');
    assert.equal(byId(report, 'issuer.metadata').status, 'skip');
    assert.equal(report.ok, false);
  });

  test('poppy.json that sets a cookie fails, but its content is still checked', async () => {
    state.poppyJson = (req, res) => json(res, 200, state.poppyDoc(), { 'set-cookie': 'visitor=1' });
    const report = await check();
    assert.equal(byId(report, 'poppy.reachable').status, 'fail');
    assert.match(byId(report, 'poppy.reachable').message, /Set-Cookie/);
    assert.equal(byId(report, 'poppy.protocol').status, 'pass');
  });

  test('GET /auth/login answers 500', async () => {
    state.login = (req, res) => res.writeHead(500, { 'content-type': 'text/plain' }).end('An error occurred while trying to initiate the login request.');
    const report = await check();
    const c = byId(report, 'login.redirect');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /answers 500/);
    assert.match(c.fix, /SDK or the tenant configuration is broken/);
    assert.equal(byId(report, 'login.authorize').status, 'skip');
    assert.deepEqual(failing(report), ['login.redirect']);
  });

  test('the issuer in poppy.json does not match the metadata', async () => {
    state.metadata = (req, res) => json(res, 200, { issuer: 'https://another-tenant.example.com/', protected_resources: [store.url], scopes_supported: ['poppy:browser-sign-in'], jwks_uri: `${issuer.url}/.well-known/jwks.json` });
    const report = await check();
    const c = byId(report, 'issuer.issuer');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /another-tenant\.example\.com/);
    assert.equal(byId(report, 'consistency.issuer').status, 'fail');
    assert.deepEqual(failing(report), ['issuer.issuer', 'consistency.issuer']);
  });

  test('an issuer without the trailing slash does not match the metadata', async () => {
    state.poppyDoc = ((doc) => () => ({ ...doc(), auth: { ...doc().auth, issuer: issuer.url } }))(state.poppyDoc);
    const report = await check();
    assert.equal(byId(report, 'poppy.issuer').status, 'fail');
    assert.match(byId(report, 'poppy.issuer').message, /does not end with a slash/);
  });

  test('auth.scopes with object values instead of description strings fails poppy.scopes', async () => {
    state.poppyDoc = ((doc) => () => ({
      ...doc(),
      auth: { ...doc().auth, scopes: { 'orders:read': { description: 'See orders' }, 'poppy:browser-sign-in': 'Use the website' } },
    }))(state.poppyDoc);
    const report = await check();
    const c = byId(report, 'poppy.scopes');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /description string.*orders:read/);
    assert.match(c.fix, /auth\.scope_hints/);
  });

  test('the API answers 200 to an unauthenticated GET /orders', async () => {
    state.orders = (req, res) => (req.headers['poppy-session'] ? json(res, 400, { error: 'invalid_session' }) : json(res, 200, []));
    const report = await check();
    const c = byId(report, 'api.auth-challenge');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /answers 200 with no credentials/);
    assert.deepEqual(failing(report), ['api.auth-challenge']);
  });

  test('a 401 without a scope in the challenge fails', async () => {
    state.orders = (req, res) => (req.headers['poppy-session'] ? json(res, 400, { error: 'invalid_session' }) : res.writeHead(401, { 'www-authenticate': 'Bearer realm="api"' }).end());
    const c = byId(await check(), 'api.auth-challenge');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /does not name a scope/);
  });

  test('a garbage Poppy-Session that is accepted fails', async () => {
    state.orders = (req, res) => res.writeHead(401, { 'www-authenticate': 'DPoP scope="orders:read"' }).end();
    const c = byId(await check(), 'api.invalid-session');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /expected 400 invalid_session/);
  });

  test('authorize that sends the browser back with an error fails, and says which', async () => {
    state.authorize = (req, res) => res.writeHead(302, { location: `${store.url}/auth/callback?error=access_denied&error_description=Service%20not%20found` }).end();
    const c = byId(await check(), 'login.authorize');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /error=access_denied \(Service not found\)/);
  });

  test('authorize that redirects in a loop fails after five hops', async () => {
    let hops = 0;
    state.authorize = (req, res) => {
      hops += 1;
      res.writeHead(302, { location: '/authorize?again=1' }).end();
    };
    const c = byId(await check(), 'login.authorize');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /more than 5 times/);
    assert.equal(hops, 6); // the first request and five redirects
  });

  test('the cookie the authorize endpoint sets is sent on the next hop', async () => {
    let seen;
    state.loginPage = (req, res) => {
      seen = req.headers.cookie;
      res.writeHead(200).end('ok');
    };
    await check();
    assert.equal(seen, 'did=1');
  });

  test('a store that answers no HEAD is a warning, and warnings do not fail the run', async () => {
    state.poppyJson = (req, res) => (req.method === 'HEAD' ? res.writeHead(404).end() : json(res, 200, state.poppyDoc()));
    const report = await check();
    const c = byId(report, 'poppy.head');
    assert.equal(c.status, 'warn');
    assert.equal(c.severity, 'warning');
    assert.equal(report.ok, true);
    assert.equal(report.summary.warnings, 1);
    const out = capture();
    assert.equal(await run({ argv: [store.url], stdout: out, internal: { local: true } }), 0);
    assert.match(out.text, /^! poppy\.head/m);
  });

  test('poppy.json without the browser sign-in scope fails when web is present', async () => {
    state.poppyDoc = ((doc) => () => ({ ...doc(), auth: { ...doc().auth, scopes: { 'orders:read': 'See orders' } } }))(state.poppyDoc);
    const c = byId(await check(), 'poppy.scopes');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /poppy:browser-sign-in/);
  });

  test('the browser-session endpoint must be on the issuer host', async () => {
    state.poppyDoc = ((doc) => () => ({ ...doc(), web: { browser_session_endpoint: 'https://elsewhere.example.com/poppy/x/browser-session' } }))(state.poppyDoc);
    const c = byId(await check(), 'poppy.session-endpoint');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /elsewhere\.example\.com/);
  });

  test('the protected-resource document must name the store and list the issuer', async () => {
    state.resource = (req, res) => json(res, 200, { resource: 'https://not-the-store.example.com', authorization_servers: ['https://x.example.com/'] });
    const report = await check();
    assert.equal(byId(report, 'resource.resource').status, 'fail');
    assert.equal(byId(report, 'resource.authorization-servers').status, 'fail');
  });

  test('issuer metadata without the browser sign-in scope, or with empty JWKS, fails', async () => {
    state.metadata = (req, res) => json(res, 200, { issuer: `${issuer.url}/`, protected_resources: [store.url], scopes_supported: ['openid'], jwks_uri: `${issuer.url}/.well-known/jwks.json` });
    state.jwks = (req, res) => json(res, 200, { keys: [] });
    const report = await check();
    assert.equal(byId(report, 'issuer.scopes').status, 'fail');
    assert.equal(byId(report, 'issuer.jwks').status, 'fail');
  });

  test('--api overrides the API origin that poppy.json names', async () => {
    state.poppyDoc = ((doc) => () => ({ ...doc(), apis: [{ type: 'openapi', url: 'http://127.0.0.1:1/openapi.json' }] }))(state.poppyDoc);
    const broken = await check();
    assert.equal(byId(broken, 'api.health').status, 'fail');
    const report = await check({ apiUrl: api.url });
    assert.equal(report.ok, true);
    assert.equal(report.api_url, api.url);
    assert.match(byId(report, 'api.openapi').message, new RegExp(`${api.url}/openapi.json`));
  });

  test('a store that lists no API skips the API checks', async () => {
    state.poppyDoc = ((doc) => () => { const { apis, ...rest } = doc(); return rest; })(state.poppyDoc);
    const report = await check();
    assert.equal(report.ok, true);
    assert.equal(byId(report, 'api.health').status, 'skip');
    assert.equal(report.api_url, null);
  });

  describe('DNS', () => {
    const HOST = 'auth.flaky.test';
    const flaky = (steps) => {
      state.issuerOrigin = `https://${HOST}`;
      return resolver({ [HOST]: steps });
    };

    for (const code of ['ENOTFOUND', 'ENODATA']) {
      test(`${code} is definitive: the host is dead at once, with no retry`, async () => {
        const dns = flaky([code]);
        const c = (await check({ deps: { lookup: dns.lookup } })).checks.find((x) => x.id === 'dns.issuer');
        assert.equal(dns.count(HOST), 1);
        assert.deepEqual(slept, []);
        assert.equal(c.status, 'fail');
        assert.match(c.message, new RegExp(`${HOST.replaceAll('.', '\\.')} does not resolve \\(${code}`));
        assert.ok(c.fix.startsWith(ISSUER_DNS_FIX));
      });
    }

    for (const code of ['EAI_AGAIN', 'ESERVFAIL']) {
      test(`${code} is retried once after a short delay; a success on the retry passes`, async () => {
        const dns = flaky([code, 'ok']);
        const c = (await check({ deps: { lookup: dns.lookup } })).checks.find((x) => x.id === 'dns.issuer');
        assert.equal(dns.count(HOST), 2);
        assert.deepEqual(slept, [1000]);
        assert.equal(c.status, 'pass');
        assert.match(c.message, /resolves \(on the second try\)/);
      });
    }

    test('a lookup that times out is retried too', async () => {
      const dns = flaky(['hang', 'ok']);
      const c = (await check({ timeout: 200, deps: { lookup: dns.lookup } })).checks.find((x) => x.id === 'dns.issuer');
      assert.equal(dns.count(HOST), 2);
      assert.equal(c.status, 'pass');
    });

    test('a transient error twice fails, and says it may be transient', async () => {
      const dns = flaky(['EAI_AGAIN', 'EAI_AGAIN']);
      const report = await check({ deps: { lookup: dns.lookup } });
      const c = report.checks.find((x) => x.id === 'dns.issuer');
      assert.equal(dns.count(HOST), 2);
      assert.equal(c.status, 'fail');
      assert.equal(report.ok, false);
      assert.match(c.message, /could not be resolved \(EAI_AGAIN, twice\): the DNS error may be transient/);
      assert.match(c.fix, /Run the check again; if it keeps failing: The Auth0 tenant or its custom domain is unreachable/);
      // like a dead host, what needs it is skipped rather than reported again
      assert.equal(report.checks.find((x) => x.id === 'issuer.metadata').status, 'skip');
    });

    test('a transient error, then NXDOMAIN on the retry, is reported as NXDOMAIN', async () => {
      const dns = flaky(['EAI_AGAIN', 'ENOTFOUND']);
      const c = (await check({ deps: { lookup: dns.lookup } })).checks.find((x) => x.id === 'dns.issuer');
      assert.match(c.message, /does not resolve \(ENOTFOUND/);
    });
  });

  test('a relative jwks_uri fails its check instead of stopping the run', async () => {
    state.metadata = (req, res) => json(res, 200, { issuer: `${issuer.url}/`, protected_resources: [store.url], scopes_supported: ['poppy:browser-sign-in'], jwks_uri: '/.well-known/jwks.json' });
    const report = await check();
    const c = byId(report, 'issuer.jwks');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /GET \/\.well-known\/jwks\.json failed \(invalid URL\)/);
    assert.deepEqual(failing(report), ['issuer.jwks']);
  });

  test('an API url that is not a URL fails the API checks instead of stopping the run', async () => {
    state.poppyDoc = ((doc) => () => ({ ...doc(), apis: [{ type: 'openapi', url: 'not a url' }] }))(state.poppyDoc);
    const report = await check();
    assert.equal(byId(report, 'poppy.apis').status, 'fail');
  });

  test('an authorize redirect to a malformed Location fails its check instead of stopping the run', async () => {
    state.authorize = (req, res) => res.writeHead(302, { location: 'http://[not-a-host' }).end();
    const c = byId(await check(), 'login.authorize');
    assert.equal(c.status, 'fail');
    assert.match(c.message, /which is not a valid URL/);
  });

  test('a bad store or API URL from the caller is an argument error, not a check', async () => {
    await assert.rejects(checkLive({ storeUrl: 'not a url' }), /storeUrl: /);
    await assert.rejects(checkLive({ storeUrl: 'https://example.com', apiUrl: 'ftp://x' }), /apiUrl: /);
  });

  test('text a server sends back is one line and capped in the report', async () => {
    state.authorize = (req, res) => res.writeHead(302, { location: `${store.url}/auth/callback?error=access_denied&error_description=${encodeURIComponent(`line one\n\u001b[2Jline two ${'x'.repeat(3000)}`)}` }).end();
    const c = byId(await check(), 'login.authorize');
    assert.equal(c.status, 'fail');
    assert.doesNotMatch(c.message, /[\u0000-\u001f]/);
    assert.ok([...c.message].length <= 1000);
    assert.ok(c.message.endsWith('…'));
  });

  test('a network error is retried once', async () => {
    let calls = 0;
    state.health = (req, res) => {
      calls += 1;
      if (calls === 1) return req.socket.destroy();
      json(res, 200, { ok: true });
    };
    const report = await check();
    assert.equal(byId(report, 'api.health').status, 'pass');
    assert.equal(calls, 2);
  });

  test('a request that times out fails with a message that says so', async () => {
    state.health = () => {}; // never answers
    const report = await check({ timeout: 300 });
    assert.equal(byId(report, 'api.health').status, 'fail');
    assert.match(byId(report, 'api.health').message, /no answer in 0\.3 seconds/);
  });

  describe('the report', () => {
    test('has the documented shape, one entry per check in a fixed order', async () => {
      state.issuerOrigin = 'https://auth.store-down.invalid';
      const report = await check({ now: Date.parse('2026-12-01T06:30:00Z') });
      assert.deepEqual(Object.keys(report), ['ok', 'store_url', 'api_url', 'issuer', 'checked_at', 'summary', 'checks']);
      assert.equal(report.checked_at, '2026-12-01T06:30:00.000Z');
      assert.deepEqual(report.checks.map((c) => c.id), CHECKS.map((c) => c.id));
      assert.equal(new Set(report.checks.map((c) => c.id)).size, report.checks.length, 'ids are unique');
      for (const c of report.checks) {
        assert.match(c.id, /^[a-z]+\.[a-z-]+$/);
        assert.ok(['error', 'warning'].includes(c.severity));
        assert.ok(['pass', 'fail', 'warn', 'skip'].includes(c.status));
        assert.equal(typeof c.title, 'string');
        assert.ok(c.message.length > 0);
        if (c.status === 'fail' || c.status === 'warn') assert.ok(c.fix.length > 0, `${c.id} has a fix hint`);
      }
      const total = report.summary.passed + report.summary.warnings + report.summary.failed + report.summary.skipped;
      assert.equal(total, CHECKS.length);
    });

    test('--json prints exactly one JSON document and the exit code follows ok', async () => {
      const out = capture();
      const code = await run({ argv: [store.url, '--json'], stdout: out, internal: { local: true } });
      assert.equal(code, 0);
      const report = JSON.parse(out.text);
      assert.equal(report.ok, true);
      assert.equal(out.text.trimEnd().split('\n').filter((l) => l.startsWith('{')).length, 1);

      state.login = (req, res) => res.writeHead(500).end();
      const failOut = capture();
      assert.equal(await run({ argv: [store.url, '--json'], stdout: failOut, internal: { local: true } }), 1);
      assert.equal(JSON.parse(failOut.text).ok, false);
    });

    test('the table has a line per check, then what is wrong and how to fix it for each failure', async () => {
      state.issuerOrigin = 'https://auth.store-down.invalid';
      const out = capture();
      assert.equal(await run({ argv: [store.url, '--timeout', String(TIMEOUT)], stdout: out, internal: { local: true } }), 1);
      const lines = out.text.split('\n');
      assert.ok(lines.some((l) => l.startsWith('✓ dns.store')));
      assert.ok(lines.some((l) => l.startsWith('✗ dns.issuer')));
      assert.ok(lines.some((l) => l.startsWith('- issuer.metadata')));
      assert.match(out.text, /What's wrong: Issuer host auth\.store-down\.invalid does not resolve/);
      assert.match(out.text, /How to fix: {3}The Auth0 tenant or its custom domain is unreachable\./);
      assert.match(out.text, /\d+ passed, 0 warnings, 1 failed, \d+ skipped/);
      // A passing run has no Problems section.
      state.issuerOrigin = issuer.url;
      assert.doesNotMatch(renderTable(await check()), /Problems/);
    });
  });

  describe('usage', () => {
    const exec = async (argv, internal) => {
      const stdout = capture();
      const stderr = capture();
      const code = await run({ argv, stdout, stderr, internal });
      return { code, out: stdout.text, err: stderr.text };
    };

    test('exit code 2 for bad usage, with a FIX line', async () => {
      for (const argv of [[], ['a', 'b'], ['--bogus'], ['https://example.com', '--timeout', 'soon'], ['https://example.com', '--api', 'nope']]) {
        const r = await exec(argv);
        assert.equal(r.code, 2, argv.join(' '));
        assert.match(r.err, /FIX: Run node scripts\/check-live\.mjs --help\./);
      }
    });

    test('plain http is refused: the loopback allowance is not a public flag', async () => {
      const r = await exec([store.url]);
      assert.equal(r.code, 2);
      assert.match(r.err, /must be an https URL/);
      assert.equal((await exec([store.url, '--local'])).code, 2);
    });

    test('--json keeps the output machine-readable even for a usage error', async () => {
      const r = await exec(['--json']);
      assert.equal(r.code, 2);
      const doc = JSON.parse(r.out);
      assert.equal(doc.ok, false);
      assert.match(doc.error, /Give the store URL/);
    });

    test('--help prints the header of the script and exits 0', async () => {
      const r = await exec(['--help']);
      assert.equal(r.code, 0);
      assert.match(r.out, /node scripts\/check-live\.mjs <store-url>/);
      assert.match(r.out, /Exit codes: 0 no errors, 1 at least one error, 2 bad usage\./);
    });
  });
});

describe('the command line, as a real process', () => {
  const exec = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 60_000 });

  test('a store whose host does not resolve exits 1 with a parseable report', () => {
    const r = exec('https://store.invalid', '--json', '--timeout', String(TIMEOUT));
    assert.equal(r.status, 1);
    const report = JSON.parse(r.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.checks.find((c) => c.id === 'dns.store').status, 'fail');
    assert.equal(report.checks.find((c) => c.id === 'poppy.reachable').status, 'skip');
  });

  test('no argument exits 2', () => {
    const r = exec();
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Give the store URL/);
  });
});

describe('helpers', () => {
  test('registrableDomain', () => {
    const cases = {
      'driftbeandemo.com': 'driftbeandemo.com',
      'auth.driftbeandemo.com': 'driftbeandemo.com',
      'store.driftbeandemo.com:8443': 'driftbeandemo.com',
      'shop.example.co.uk': 'example.co.uk',
      'login.shop.example.co.uk': 'example.co.uk',
      'my-store.vercel.app': 'my-store.vercel.app',
      'api.my-store.vercel.app': 'my-store.vercel.app',
      'someone.github.io': 'someone.github.io',
      'x.com.au': 'x.com.au',
      '127.0.0.1:3000': '127.0.0.1',
      localhost: 'localhost',
    };
    for (const [host, expected] of Object.entries(cases)) assert.equal(registrableDomain(host), expected, host);
    // Two different projects on a shared suffix are different sites.
    assert.notEqual(registrableDomain('a.vercel.app'), registrableDomain('b.vercel.app'));
    assert.notEqual(registrableDomain('shop.example.co.uk'), registrableDomain('shop.other.co.uk'));
  });

  test('evaluateCertificate warns within 14 days of expiry', () => {
    const now = Date.parse('2026-12-01T00:00:00Z');
    assert.deepEqual(evaluateCertificate('Dec 10 12:00:00 2026 GMT', now), { known: true, expires: '2026-12-10', daysLeft: 9, soon: true });
    assert.equal(evaluateCertificate('Dec 15 00:00:00 2026 GMT', now).soon, false); // exactly 14 days left
    assert.equal(evaluateCertificate('Dec 14 23:00:00 2026 GMT', now).soon, true);
    assert.equal(evaluateCertificate('Feb 18 00:00:00 2027 GMT', now).soon, false);
    assert.equal(evaluateCertificate('not a date', now).known, false);
  });

  test('describeTlsError names the cause and keeps an unknown code', () => {
    assert.match(describeTlsError('CERT_HAS_EXPIRED')[0], /expired/);
    assert.match(describeTlsError('ERR_TLS_CERT_ALTNAME_INVALID')[0], /different host/);
    assert.match(describeTlsError('DEPTH_ZERO_SELF_SIGNED_CERT')[0], /not signed by a trusted authority/);
    assert.match(describeTlsError('ECONNRESET')[0], /ECONNRESET/);
  });

  test('parseOrigin accepts https, and http on loopback only when local', () => {
    assert.ok(parseOrigin('https://driftbeandemo.com').url);
    assert.ok(parseOrigin('http://example.com').error);
    assert.ok(parseOrigin('http://127.0.0.1:3000').error);
    assert.ok(parseOrigin('http://127.0.0.1:3000', { local: true }).url);
    assert.ok(parseOrigin('http://example.com', { local: true }).error);
    assert.ok(parseOrigin('nope').error);
  });
});
