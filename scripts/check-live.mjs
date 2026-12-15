#!/usr/bin/env node
// Checks a deployed Poppy store from the outside, the way a real agent meets it, and says what is wrong and how to fix it.
// It needs no credentials: every request is a public GET (plus one HEAD).
//
//   npm run check:live -- https://driftbeandemo.com
//   node scripts/check-live.mjs <store-url> [--json] [--timeout 10000] [--api <api-url>]
//
// It starts from the store URL alone and reads the rest from the store's own /.well-known/poppy.json: the issuer, the API
// (apis[].url) and the browser-session endpoint. It then checks
//   DNS and TLS for the store, the API and the issuer (the Auth0 tenant or its custom domain)
//   /.well-known/poppy.json and /.well-known/oauth-protected-resource on the store
//   the issuer's /.well-known/oauth-authorization-server metadata: protected_resources, scopes and the JWKS
//   the API: /health, its OpenAPI document, the 401 challenge on GET /orders and the answer to a garbage Poppy-Session
//   the sign-in: GET /auth/login, then the issuer's authorize page
//   that the store and the issuer share a registrable domain, and that every source names the same issuer
//
// Options:
//   --json            one JSON report on stdout, nothing else
//   --timeout <ms>    per-request timeout, default 10000. A request that fails on the network is retried once
//   --api <url>       the API's origin, when it is not the one poppy.json lists
//   --help
//
// One line per check: ✓ passed, ✗ failed (an error), ! warning, - skipped. Each ✗ and ! is followed by what is wrong and
// how to fix it. Warnings do not fail the run.
// Exit codes: 0 no errors, 1 at least one error, 2 bad usage.

import { lookup as dnsLookup, resolveCname as dnsResolveCname } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const POPPY_SCOPE = 'poppy:browser-sign-in';
const CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 10_000;
const EXPIRY_WARNING_DAYS = 14;
const MAX_REDIRECTS = 5;
/** DNS answers that settle it: the name doesn't exist (NXDOMAIN), or has no address records. Anything else is retried. */
const DEFINITIVE_DNS = new Set(['ENOTFOUND', 'ENODATA']);
const DNS_RETRY_DELAY_MS = 1000;
const USER_AGENT = 'drift-bean-check-live';
const SYMBOL = { pass: '✓', warn: '!', fail: '✗', skip: '-' };
const ISSUER_DNS_FIX = "The Auth0 tenant or its custom domain is unreachable. Check the tenant's status and the custom domain's CNAME.";
const TENANT_SETUP = 'docs/tenant-setup.md#4-enable-poppy-for-a-public-store';

/** Every check: a stable id, the severity of a failure, and a title that says what it verifies. */
export const CHECKS = [
  ['dns.store', 'error', 'Store host resolves'],
  ['tls.store', 'error', 'Store serves a valid certificate'],
  ['poppy.reachable', 'error', 'poppy.json answers 200 with JSON, with no redirect and no cookie'],
  ['poppy.head', 'warning', 'poppy.json answers HEAD'],
  ['poppy.protocol', 'error', 'poppy.json protocol_version is 1.0'],
  ['poppy.org-domain', 'error', 'poppy.json organization.domain is the store host'],
  ['poppy.issuer', 'error', 'poppy.json auth.issuer is an https URL that ends with a slash'],
  ['poppy.scopes', 'error', `poppy.json auth.scopes is present, and lists ${POPPY_SCOPE} when web is`],
  ['poppy.session-endpoint', 'error', 'poppy.json web.browser_session_endpoint is on the issuer host'],
  ['poppy.apis', 'error', 'poppy.json apis[].url are https'],
  ['resource.document', 'error', 'oauth-protected-resource answers 200 with JSON'],
  ['resource.resource', 'error', "oauth-protected-resource names the store's origin"],
  ['resource.authorization-servers', 'error', 'oauth-protected-resource lists the issuer'],
  ['dns.issuer', 'error', 'Issuer host resolves'],
  ['tls.issuer', 'error', 'Issuer serves a valid certificate'],
  ['issuer.metadata', 'error', 'Issuer metadata answers 200 with JSON'],
  ['issuer.issuer', 'error', 'Issuer metadata names the same issuer, trailing slash included'],
  ['issuer.protected-resources', 'error', "Issuer metadata protected_resources lists the store's origin"],
  ['issuer.scopes', 'error', `Issuer metadata scopes_supported includes ${POPPY_SCOPE}`],
  ['issuer.jwks', 'error', 'Issuer jwks_uri answers 200 with keys'],
  ['dns.api', 'error', 'API host resolves'],
  ['tls.api', 'error', 'API serves a valid certificate'],
  ['api.health', 'error', 'API GET /health answers 200'],
  ['api.openapi', 'error', 'API OpenAPI document answers 200 with an openapi field'],
  ['api.auth-challenge', 'error', 'API answers an unauthenticated GET /orders with 401 and a challenge that names a scope'],
  ['api.invalid-session', 'error', 'API answers a garbage Poppy-Session with 400 invalid_session'],
  ['login.redirect', 'error', 'GET /auth/login redirects to the issuer\'s authorize endpoint'],
  ['login.authorize', 'error', "The authorize URL reaches the issuer's login page without an error"],
  ['domain.same-site', 'warning', 'Store and issuer share a registrable domain'],
  ['consistency.issuer', 'error', 'poppy.json, the login redirect and the issuer metadata agree on the issuer'],
].map(([id, severity, title]) => ({ id, severity, title }));

const META = new Map(CHECKS.map((c) => [c.id, c]));
const ROLE_LABEL = { store: 'Store', api: 'API', issuer: 'Issuer' };

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const MAX_LINE = 1000;
/**
 * Messages quote what servers answered (a Location, an error_description, a header). Make each one line of printable
 * text, at most MAX_LINE characters, so a hostile or broken answer can't move the terminal cursor, start a line of its
 * own in a CI log, or bloat the report.
 */
export function oneLine(text) {
  const clean = String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ');
  const chars = [...clean];
  return chars.length > MAX_LINE ? `${chars.slice(0, MAX_LINE - 1).join('')}…` : clean;
}
const isLoopback = (hostname) => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname);

// ---- Helpers that need no network ------------------------------------------------------------------------------------

/** Parses a store, API or issuer URL. `local` (tests only) also accepts http on a loopback address. */
export function parseOrigin(input, { local = false } = {}) {
  let url;
  try {
    url = new URL(input);
  } catch {
    return { error: `${input} is not a URL.` };
  }
  if (url.protocol === 'https:' || (local && url.protocol === 'http:' && isLoopback(url.hostname))) return { url };
  return { error: `${input} must be an https URL: agents refuse plain http.` };
}

// Public suffixes with two labels, so `shop.example.co.uk` and `my-store.vercel.app` are not treated as one site with
// every other `.co.uk` or `.vercel.app` host. A short list on purpose; the full one is the Public Suffix List.
const TWO_LABEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'co.in', 'co.kr', 'co.za',
  'com.br', 'com.mx', 'com.ar', 'com.cn', 'com.tr', 'com.sg', 'com.hk', 'com.tw',
  'vercel.app', 'now.sh', 'github.io', 'gitlab.io', 'netlify.app', 'herokuapp.com', 'pages.dev', 'workers.dev', 'web.app',
  'firebaseapp.com', 'appspot.com', 'azurewebsites.net', 'cloudfront.net', 'onrender.com', 'fly.dev', 'ngrok.app',
  'ngrok.io', 'ngrok-free.app', 'trycloudflare.com', 'loca.lt',
]);

/** The registrable domain of a host (an IP address is its own). The Playground follows the browser join within one. */
export function registrableDomain(host) {
  const hostname = host.replace(/:\d+$/, '').replace(/\.$/, '').toLowerCase();
  if (isIP(hostname) || hostname.startsWith('[')) return hostname;
  const labels = hostname.split('.');
  if (labels.length <= 2) return hostname;
  return TWO_LABEL_SUFFIXES.has(labels.slice(-2).join('.')) ? labels.slice(-3).join('.') : labels.slice(-2).join('.');
}

/** When a certificate that validated expires, and whether that is soon. `validTo` is Node's `valid_to` string. */
export function evaluateCertificate(validTo, now = Date.now()) {
  const expires = Date.parse(validTo);
  if (Number.isNaN(expires)) return { known: false, soon: false };
  const daysLeft = Math.floor((expires - now) / 86_400_000);
  return { known: true, expires: new Date(expires).toISOString().slice(0, 10), daysLeft, soon: daysLeft < EXPIRY_WARNING_DAYS };
}

const TLS_RENEW_FIX =
  "Managed certificates (Vercel, Auth0 custom domains) renew by themselves while the domain's DNS still points at the host. Check the domain's CNAME and CAA records and its status in the Vercel dashboard (Domains) or the Auth0 dashboard (Branding, Custom Domains).";
const TLS_UNTRUSTED = ['the certificate is not signed by a trusted authority', 'Serve a certificate from a public authority together with its chain. A managed certificate from your host or from Auth0 does that.'];
const TLS_PROBLEMS = {
  CERT_HAS_EXPIRED: ['the certificate has expired', TLS_RENEW_FIX],
  ERR_TLS_CERT_ALTNAME_INVALID: ['the certificate is for a different host name', "The host answers with another site's certificate. Add the domain to its project at your host, or point the DNS record at the right host."],
  DEPTH_ZERO_SELF_SIGNED_CERT: TLS_UNTRUSTED,
  SELF_SIGNED_CERT_IN_CHAIN: TLS_UNTRUSTED,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: TLS_UNTRUSTED,
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: TLS_UNTRUSTED,
};

/** What a failed TLS handshake means, by Node's error code. */
export function describeTlsError(code) {
  return TLS_PROBLEMS[code] ?? [`no TLS handshake (${code})`, 'Check that the host answers on port 443 and that nothing in front of it blocks the connection.'];
}

/** Opens a verified TLS connection and reads the certificate. Resolves `{ validTo }` or `{ error }`; never rejects. */
export function readCertificate(hostname, port, timeout) {
  return new Promise((resolve) => {
    const socket = tlsConnect({ host: hostname, port, ...(isIP(hostname) ? {} : { servername: hostname }), timeout, rejectUnauthorized: true });
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      resolve({ validTo: cert?.valid_to });
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve({ error: 'ETIMEDOUT' });
    });
    socket.once('error', (err) => resolve({ error: err.code ?? err.message }));
  });
}

function withTimeout(promise, ms) {
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { code: 'ETIMEOUT' })), ms);
  });
  return Promise.race([promise, timedOut]).finally(() => clearTimeout(timer));
}

/** Runs the tasks with at most `limit` in flight. */
async function pool(tasks, limit = CONCURRENCY) {
  const queue = [...tasks];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await queue.shift()();
  }));
}

function describeNetworkError(err, timeout) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return `no answer in ${timeout / 1000} seconds`;
  return err?.cause?.code ?? err?.code ?? err?.message ?? 'request failed';
}

/** A fetch that never throws: redirects are not followed, a network error is retried once, a host that did not resolve is skipped. */
function makeRequester({ timeout, dead }) {
  async function once(url, { method = 'GET', headers = {} }) {
    const res = await fetch(url, {
      method,
      redirect: 'manual',
      headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...headers },
      signal: AbortSignal.timeout(timeout),
    });
    const text = method === 'HEAD' ? '' : await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return {
      status: res.status,
      location: res.headers.get('location') ?? undefined,
      challenge: res.headers.get('www-authenticate') ?? undefined,
      cookies: res.headers.getSetCookie(),
      text,
      json,
    };
  }
  return async (url, options = {}) => {
    // A URL from a remote document (jwks_uri, an API's url) can be relative or malformed: that fails its check, it
    // doesn't stop the run.
    let host;
    try {
      host = new URL(url).host;
    } catch {
      return { error: 'invalid URL' };
    }
    if (dead.has(host)) return { skipped: `${host} does not resolve` };
    let last;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await once(url, options);
      } catch (err) {
        last = err;
      }
    }
    return { error: describeNetworkError(last, timeout) };
  };
}

const isRedirect = (res) => res.status >= 300 && res.status < 400;
/** What a request came to, to follow "GET <url>": failed (ECONNREFUSED), redirects (301) to /x, answers 500. */
function outcome(res) {
  if (res.error) return `failed (${res.error})`;
  if (isRedirect(res)) return `redirects (${res.status}) to ${res.location ?? 'somewhere'}`;
  return `answers ${res.status}`;
}

// ---- The checks ------------------------------------------------------------------------------------------------------

/**
 * Runs every check against a store and returns the report. Never throws for a failing site.
 * `local` and `deps` are for the tests: `local` accepts http on a loopback address and skips TLS and the same-site rule;
 * `deps` replaces DNS and the certificate probe.
 */
export async function checkLive({ storeUrl, apiUrl: apiOverride, timeout = DEFAULT_TIMEOUT_MS, local = false, deps = {}, now = Date.now() }) {
  const d = { lookup: dnsLookup, resolveCname: dnsResolveCname, readCertificate, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), ...deps };
  // The two URLs the caller passes are checked here; every URL taken from a remote answer is parsed inside a try below.
  const storeArg = parseOrigin(storeUrl, { local });
  if (storeArg.error) throw new TypeError(`storeUrl: ${storeArg.error}`);
  const store = storeArg.url;
  if (apiOverride !== undefined && parseOrigin(apiOverride, { local }).error) throw new TypeError(`apiUrl: ${parseOrigin(apiOverride, { local }).error}`);
  const dead = new Set(); // hosts that did not resolve: requests to them are skipped, not timed out
  const request = makeRequester({ timeout, dead });
  const results = new Map();
  const secure = (value) => {
    const parsed = parseOrigin(value, { local });
    return Boolean(parsed.url);
  };

  const record = (id, status, message, fix) => {
    const check = META.get(id);
    const severity = status === 'fail' ? 'error' : status === 'warn' ? 'warning' : check.severity;
    results.set(id, { id, severity, title: check.title, status, message: oneLine(message), ...(fix ? { fix: oneLine(fix) } : {}) });
  };
  const pass = (id, message) => record(id, 'pass', message);
  const fail = (id, message, fix) => record(id, META.get(id).severity === 'error' ? 'fail' : 'warn', message, fix);
  const skip = (id, reason) => record(id, 'skip', `skipped: ${reason}`);
  const skipAll = (ids, reason) => ids.forEach((id) => skip(id, reason));

  // DNS and TLS for one host, probed once however many roles it plays.
  const probes = new Map();
  function probe(origin) {
    const url = new URL(origin);
    if (!probes.has(url.host)) {
      probes.set(url.host, (async () => {
        const resolve = async () => (await withTimeout(d.lookup(url.hostname, { all: true }), timeout)).map((a) => a.address);
        let dns;
        try {
          dns = { ok: true, addresses: await resolve() };
        } catch (first) {
          // NXDOMAIN or an answer with no address is definitive. Anything else (EAI_AGAIN, SERVFAIL, a timeout) may be
          // a blip on the resolver's side, so ask once more before calling the host dead and opening an alert.
          let err = first;
          let retried = false;
          if (!DEFINITIVE_DNS.has(first.code)) {
            retried = true;
            await d.sleep(DNS_RETRY_DELAY_MS);
            try {
              dns = { ok: true, addresses: await resolve(), retried };
            } catch (second) {
              err = second;
            }
          }
          if (!dns) {
            let cname;
            try {
              [cname] = await withTimeout(d.resolveCname(url.hostname), timeout);
            } catch {
              /* no CNAME either */
            }
            dns = { ok: false, code: err.code ?? 'ERROR', cname, transient: !DEFINITIVE_DNS.has(err.code), retried };
            dead.add(url.host);
          }
        }
        const tls = dns.ok && !local && url.protocol === 'https:' ? await d.readCertificate(url.hostname, Number(url.port) || 443, timeout) : undefined;
        return { dns, tls };
      })());
    }
    return probes.get(url.host);
  }

  async function checkHost(role, origin) {
    const { hostname } = new URL(origin);
    const label = ROLE_LABEL[role];
    const { dns, tls } = await probe(origin);
    if (dns.ok) pass(`dns.${role}`, `${label} host ${hostname} resolves${dns.retried ? ' (on the second try)' : ''}`);
    else if (dns.transient) {
      const message = `${label} host ${hostname} could not be resolved (${dns.code}, ${dns.retried ? 'twice' : 'once'}): the DNS error may be transient`;
      const then = role === 'issuer' ? ISSUER_DNS_FIX : `Check the DNS records for ${hostname} and that the domain is added to the ${role === 'store' ? 'storefront' : 'API'} project at your host.`;
      fail(`dns.${role}`, message, `${dns.code} is a resolver failure, not an answer that the name doesn't exist, so it can be a blip on the network that ran the check. Run the check again; if it keeps failing: ${then}`);
    } else {
      const chain = dns.cname ? `; it is a CNAME to ${dns.cname}, which has no address` : '';
      const message = `${label} host ${hostname} does not resolve (${dns.code}${chain})`;
      if (role === 'issuer') {
        const cause = dns.cname
          ? ` ${hostname} is a CNAME to ${dns.cname}, which has no address: the tenant's DNS environment may have been removed, or the custom domain needs verifying again (Auth0 dashboard, Branding, Custom Domains).`
          : ` ${hostname} has no DNS records: the custom domain's CNAME is missing or was deleted.`;
        fail('dns.issuer', message, `${ISSUER_DNS_FIX}${cause}`);
      } else {
        fail(`dns.${role}`, message, `Check the DNS records for ${hostname} (an A or CNAME record pointing at your host) and that the domain is added to the ${role === 'store' ? 'storefront' : 'API'} project at your host.`);
      }
    }
    if (!dns.ok) skip(`tls.${role}`, `${hostname} does not resolve`);
    else if (!tls) skip(`tls.${role}`, 'not https (local test mode)');
    else if (tls.error) {
      const [problem, fix] = describeTlsError(tls.error);
      fail(`tls.${role}`, `${label} host ${hostname}: ${problem}`, fix);
    } else {
      const cert = evaluateCertificate(tls.validTo, now);
      if (cert.known && cert.soon) record(`tls.${role}`, 'warn', `${label} certificate for ${hostname} expires in ${Math.max(cert.daysLeft, 0)} days (${cert.expires})`, TLS_RENEW_FIX);
      else pass(`tls.${role}`, `${label} certificate for ${hostname} is valid${cert.known ? ` until ${cert.expires}` : ''}`);
    }
  }

  // 1. The store's own host.
  await pool([() => checkHost('store', store.origin)]);

  // 2. The store's two discovery documents.
  let poppyRes;
  let headRes;
  let resourceRes;
  await pool([
    async () => { poppyRes = await request(`${store.origin}/.well-known/poppy.json`); },
    async () => { headRes = await request(`${store.origin}/.well-known/poppy.json`, { method: 'HEAD' }); },
    async () => { resourceRes = await request(`${store.origin}/.well-known/oauth-protected-resource`); },
  ]);
  const poppy = analysePoppy();
  const issuer = poppy && typeof poppy.auth?.issuer === 'string' && parseOrigin(poppy.auth.issuer, { local }).url ? poppy.auth.issuer : undefined;
  const issuerUrl = issuer ? issuer.replace(/\/*$/, '/') : undefined;
  analyseResource();

  function analysePoppy() {
    const ids = CHECKS.map((c) => c.id).filter((id) => id.startsWith('poppy.'));
    if (poppyRes.skipped) {
      skipAll(ids, poppyRes.skipped);
      return undefined;
    }
    const problems = [];
    const fixes = [];
    let doc;
    if (poppyRes.error) {
      problems.push(`GET /.well-known/poppy.json failed: ${poppyRes.error}`);
      fixes.push('Check that the storefront is deployed and answering, and its DNS and certificate (see the dns.store and tls.store checks).');
    } else if (isRedirect(poppyRes)) {
      problems.push(`GET /.well-known/poppy.json redirects (${poppyRes.status}) to ${poppyRes.location ?? 'somewhere'}`);
      fixes.push('Discovery must be served directly from the store host. If the store redirects (an apex to www, or http to https), check the canonical https host instead, and set POPPY_DOMAIN and APP_BASE_URL to it. Exclude /.well-known/ from any redirect rule.');
    } else if (poppyRes.status !== 200) {
      problems.push(`GET /.well-known/poppy.json answers ${poppyRes.status}`);
      fixes.push(poppyRes.status === 404
        ? 'The Poppy SDK serves the discovery document from the storefront (in this sample, auth0.middleware in apps/web/proxy.ts, with the document in apps/web/poppy.json). Check that its matcher lets /.well-known/ through and that AUTH0_DOMAIN and AUTH0_CLIENT_ID were set for the production build.'
        : "The storefront failed to answer. Check the deployment's runtime logs.");
    } else if (!isObject(poppyRes.json)) {
      problems.push('GET /.well-known/poppy.json does not return a JSON object');
      fixes.push('Something answers 200 for this path that is not the Poppy discovery document (a catch-all page, a CDN error page). Check what the store serves at /.well-known/poppy.json.');
    } else {
      doc = poppyRes.json;
    }
    if (poppyRes.cookies?.length) {
      problems.push('it sets a cookie (Set-Cookie)');
      fixes.push('Discovery documents are public and cached by agents. Stop the cookie being set on /.well-known/: look at the CDN, the proxy and any middleware that sets one on every response.');
    }
    if (problems.length) fail('poppy.reachable', problems.join('; '), fixes.join(' '));
    else pass('poppy.reachable', 'GET /.well-known/poppy.json answers 200 with JSON, no redirect and no cookie');

    if (headRes.skipped) skip('poppy.head', headRes.skipped);
    else if (!headRes.error && headRes.status === 200) pass('poppy.head', 'HEAD /.well-known/poppy.json answers 200');
    else fail('poppy.head', `HEAD /.well-known/poppy.json ${outcome(headRes)}`, 'Some agents and monitors probe discovery with HEAD. The SDK middleware serves GET only, so this is a warning; a store that must answer HEAD needs a route or a rewrite for it.');

    if (!doc) {
      skipAll(ids.filter((id) => id !== 'poppy.reachable' && id !== 'poppy.head'), 'poppy.json is not available');
      return undefined;
    }
    const auth = isObject(doc.auth) ? doc.auth : {};
    const web = isObject(doc.web) && doc.web.disabled !== true ? doc.web : undefined;

    if (doc.protocol_version === '1.0') pass('poppy.protocol', 'protocol_version is "1.0"');
    else fail('poppy.protocol', `protocol_version is ${JSON.stringify(doc.protocol_version)}, expected "1.0"`, 'Rewrite poppy.json with the current Poppy CLI (auth0 poppy setup ... --out apps/web/poppy.json) and redeploy.');

    const orgDomain = doc.organization?.domain;
    if (orgDomain === store.host) pass('poppy.org-domain', `organization.domain is ${store.host}`);
    else fail('poppy.org-domain', `organization.domain is ${JSON.stringify(orgDomain)}, but the store is at ${store.host}`, `Set POPPY_DOMAIN to ${store.host} (host only: no scheme, port or path) on the storefront deployment and redeploy. Agents compare it with the URL they were given.`);

    if (typeof auth.issuer !== 'string') {
      fail('poppy.issuer', 'auth.issuer is missing', 'Rewrite poppy.json with auth0 poppy setup ... --out apps/web/poppy.json, or set AUTH0_DOMAIN and AUTH0_CLIENT_ID so the storefront writes it, then redeploy.');
    } else {
      const issues = [];
      if (!secure(auth.issuer)) issues.push('is not an https URL');
      if (!auth.issuer.endsWith('/')) issues.push('does not end with a slash');
      if (issues.length) fail('poppy.issuer', `auth.issuer ${auth.issuer} ${issues.join(' and ')}`, 'Set AUTH0_DOMAIN to the domain agents see (a custom domain changes the issuer) and rewrite poppy.json: the issuer is https://<domain>/ with the trailing slash.');
      else pass('poppy.issuer', `auth.issuer is ${auth.issuer}`);
    }

    if (!isObject(auth.scopes)) {
      fail('poppy.scopes', 'auth.scopes is missing', 'Rewrite poppy.json with auth0 poppy setup ... --out apps/web/poppy.json, which lists the API scopes agents may ask for.');
    } else {
      const invalidScopes = Object.entries(auth.scopes)
        .filter(([, value]) => typeof value !== 'string' || !value.trim())
        .map(([name]) => name);
      if (invalidScopes.length) {
        fail('poppy.scopes', `auth.scopes must map each scope to a description string, not an object (invalid: ${invalidScopes.join(', ')})`, 'Put description strings in auth.scopes and hints in auth.scope_hints, or rewrite poppy.json with auth0 poppy setup ... --out apps/web/poppy.json, then redeploy.');
      } else if (web && !(POPPY_SCOPE in auth.scopes)) {
        fail('poppy.scopes', `web is present but auth.scopes does not list ${POPPY_SCOPE}`, `Agents need ${POPPY_SCOPE} to join a browser. Rewrite poppy.json with auth0 poppy setup, which adds it, then redeploy.`);
      } else {
        pass('poppy.scopes', `auth.scopes lists ${Object.keys(auth.scopes).length} scopes${web ? `, ${POPPY_SCOPE} included` : ''}`);
      }
    }

    if (!web) {
      pass('poppy.session-endpoint', 'poppy.json has no web section, so no browser join is offered');
    } else {
      const issuerHost = typeof auth.issuer === 'string' && secure(auth.issuer) ? new URL(auth.issuer).host : undefined;
      let endpointHost;
      try {
        endpointHost = new URL(web.browser_session_endpoint).host;
      } catch {
        /* not a URL */
      }
      if (!endpointHost) fail('poppy.session-endpoint', `web.browser_session_endpoint is ${JSON.stringify(web.browser_session_endpoint)}, not a URL`, 'Rewrite poppy.json with auth0 poppy setup, which writes <issuer>poppy/<client id>/browser-session.');
      else if (!issuerHost) skip('poppy.session-endpoint', 'poppy.json has no usable issuer to compare with');
      else if (endpointHost === issuerHost) pass('poppy.session-endpoint', `web.browser_session_endpoint is on ${issuerHost}`);
      else fail('poppy.session-endpoint', `web.browser_session_endpoint is on ${endpointHost}, but the issuer is ${issuerHost}`, `The browser-session endpoint must be on the issuer's host. Rerun auth0 poppy setup for the tenant or custom domain that issues the tokens (${issuerHost}).`);
    }

    const apis = Array.isArray(doc.apis) ? doc.apis : [];
    const insecure = apis.filter((a) => typeof a?.url !== 'string' || !secure(a.url));
    if (!apis.length) pass('poppy.apis', 'poppy.json lists no APIs');
    else if (insecure.length) fail('poppy.apis', `apis[].url is not https for ${insecure.map((a) => JSON.stringify(a?.url)).join(', ')}`, 'The Poppy specification requires https URLs. Set the API identifier (AUTH0_AUDIENCE) and the OpenAPI URL to https and rewrite poppy.json.');
    else pass('poppy.apis', `${apis.length} API${apis.length === 1 ? '' : 's'} listed, all https`);
    return doc;
  }

  function analyseResource() {
    const ids = ['resource.document', 'resource.resource', 'resource.authorization-servers'];
    if (resourceRes.skipped) return skipAll(ids, resourceRes.skipped);
    if (resourceRes.error || resourceRes.status !== 200 || !isObject(resourceRes.json)) {
      fail('resource.document', `GET /.well-known/oauth-protected-resource ${resourceRes.error || resourceRes.status !== 200 ? outcome(resourceRes) : 'does not return a JSON object'}`, 'The Poppy SDK serves this document next to poppy.json. Check the storefront deployment and its logs, and that /.well-known/ reaches the SDK middleware.');
      return skipAll(ids.slice(1), 'oauth-protected-resource is not available');
    }
    pass('resource.document', 'GET /.well-known/oauth-protected-resource answers 200 with JSON');
    const body = resourceRes.json;
    if (body.resource === store.origin) pass('resource.resource', `resource is ${store.origin}`);
    else fail('resource.resource', `resource is ${JSON.stringify(body.resource)}, expected ${store.origin}`, `Set POPPY_DOMAIN to ${store.host} (host only) and APP_BASE_URL to ${store.origin} on the storefront deployment, and redeploy.`);
    if (!issuer) skip('resource.authorization-servers', 'poppy.json has no usable issuer to look for');
    else if (Array.isArray(body.authorization_servers) && body.authorization_servers.includes(issuer)) pass('resource.authorization-servers', `authorization_servers lists ${issuer}`);
    else fail('resource.authorization-servers', `authorization_servers ${JSON.stringify(body.authorization_servers ?? null)} does not include ${issuer}`, 'The SDK derives it from the same issuer as poppy.json. Redeploy the storefront so both documents come from one build, and check AUTH0_DOMAIN.');
  }

  // 3. The issuer and the API: where are they?
  const apiEntries = Array.isArray(poppy?.apis) ? poppy.apis.filter((a) => typeof a?.url === 'string' && (a.type === undefined || a.type === 'openapi')) : [];
  let apiOrigin;
  if (apiOverride) apiOrigin = new URL(apiOverride).origin;
  else if (apiEntries.length) {
    try {
      apiOrigin = new URL(apiEntries[0].url).origin;
    } catch {
      /* poppy.apis already failed */
    }
  }
  const openapiUrls = apiEntries.map((a) => {
    try {
      const url = new URL(a.url);
      return apiOverride ? `${apiOrigin}${url.pathname}${url.search}` : url.href;
    } catch {
      return undefined;
    }
  }).filter(Boolean);
  if (!openapiUrls.length && apiOrigin) openapiUrls.push(`${apiOrigin}/openapi.json`);

  const hostTasks = [];
  if (issuerUrl) hostTasks.push(() => checkHost('issuer', new URL(issuerUrl).origin));
  else skipAll(['dns.issuer', 'tls.issuer'], 'poppy.json has no usable issuer');
  if (apiOrigin) hostTasks.push(() => checkHost('api', apiOrigin));
  else skipAll(['dns.api', 'tls.api'], 'poppy.json lists no API (pass --api to name one)');
  await pool(hostTasks);

  // 4. Issuer metadata, API and sign-in, in parallel.
  let metaIssuer;
  let loginLocation;
  const tasks = [];
  const issuerIds = CHECKS.map((c) => c.id).filter((id) => id.startsWith('issuer.'));
  if (!issuerUrl) skipAll(issuerIds, 'poppy.json has no usable issuer');
  else tasks.push(async () => {
    const res = await request(`${issuerUrl}.well-known/oauth-authorization-server`);
    if (res.skipped) return skipAll(issuerIds, res.skipped);
    if (res.error || res.status !== 200 || !isObject(res.json)) {
      fail('issuer.metadata', `GET ${issuerUrl}.well-known/oauth-authorization-server ${res.error || res.status !== 200 ? outcome(res) : 'does not return a JSON object'}`, "The tenant does not publish its metadata at the issuer. Check the tenant's status and that the issuer in poppy.json is the tenant's domain or its custom domain, with the trailing slash.");
      return skipAll(issuerIds.slice(1), 'the issuer metadata is not available');
    }
    pass('issuer.metadata', `GET ${issuerUrl}.well-known/oauth-authorization-server answers 200 with JSON`);
    const meta = res.json;
    metaIssuer = meta.issuer;
    if (meta.issuer === issuer) pass('issuer.issuer', `issuer is ${issuer}`);
    else fail('issuer.issuer', `the metadata's issuer is ${JSON.stringify(meta.issuer)}, but poppy.json says ${issuer}`, `They must match exactly, trailing slash included. Set AUTH0_DOMAIN to the domain the tenant reports (a custom domain changes the issuer), then rewrite poppy.json and redeploy.`);

    const resources = meta.protected_resources;
    if (Array.isArray(resources) && resources.includes(store.origin)) pass('issuer.protected-resources', `protected_resources lists ${store.origin}`);
    else {
      const message = Array.isArray(resources)
        ? `protected_resources does not list ${store.origin}, so real agents refuse the store at discovery`
        : 'the metadata has no protected_resources (it is missing or null), so real agents refuse the store at discovery';
      fail('issuer.protected-resources', message, `Poppy is not enabled for this store on the tenant, or the tenant was rebuilt. Run auth0 poppy setup --company-domain ${store.host} ... (${TENANT_SETUP}), which configures the tenant's metadata for the store.`);
    }

    if (Array.isArray(meta.scopes_supported) && meta.scopes_supported.includes(POPPY_SCOPE)) pass('issuer.scopes', `scopes_supported includes ${POPPY_SCOPE}`);
    else fail('issuer.scopes', `scopes_supported does not include ${POPPY_SCOPE}`, `The tenant lists it once Poppy is enabled for the app (auth0 poppy setup, ${TENANT_SETUP}). Without it an agent cannot join a browser.`);

    if (typeof meta.jwks_uri !== 'string') {
      fail('issuer.jwks', 'the metadata has no jwks_uri', "The tenant's metadata is incomplete. Check the tenant's status.");
    } else {
      const jwks = await request(meta.jwks_uri);
      const keys = jwks.json?.keys;
      if (jwks.skipped) skip('issuer.jwks', jwks.skipped);
      else if (!jwks.error && jwks.status === 200 && Array.isArray(keys) && keys.length) pass('issuer.jwks', `${meta.jwks_uri} answers 200 with ${keys.length} key${keys.length === 1 ? '' : 's'}`);
      else fail('issuer.jwks', `GET ${meta.jwks_uri} ${jwks.error || jwks.status !== 200 ? outcome(jwks) : 'returns no keys'}`, 'Agents verify tokens against these keys. Check the tenant\'s status and that its signing keys were not removed.');
    }
  });

  const apiIds = ['api.health', 'api.openapi', 'api.auth-challenge', 'api.invalid-session'];
  if (!apiOrigin) skipAll(apiIds, 'poppy.json lists no API (pass --api to name one)');
  else {
    tasks.push(async () => {
      const res = await request(`${apiOrigin}/health`);
      if (res.skipped) skip('api.health', res.skipped);
      else if (!res.error && res.status === 200) pass('api.health', `GET ${apiOrigin}/health answers 200`);
      else fail('api.health', `GET ${apiOrigin}/health ${outcome(res)}`, "The API is down or misrouted. Check the API project's latest deployment and runtime logs at your host.");
    });
    tasks.push(async () => {
      const found = [];
      const problems = [];
      for (const url of openapiUrls) {
        const res = await request(url);
        if (res.skipped) {
          skip('api.openapi', res.skipped);
          return;
        }
        if (!res.error && res.status === 200 && isObject(res.json) && 'openapi' in res.json) found.push(url);
        else problems.push(`GET ${url} ${res.error || res.status !== 200 ? outcome(res) : 'is not an OpenAPI document'}`);
      }
      if (problems.length) fail('api.openapi', `the OpenAPI document is not served: ${problems.join('; ')}`, 'Agents read the API from poppy.json apis[].url. Check that the URL is the API\'s own /openapi.json and that the API deployment is current.');
      else pass('api.openapi', `${found.join(', ')} answers 200 with an openapi field`);
    });
    tasks.push(async () => {
      const res = await request(`${apiOrigin}/orders`);
      if (res.skipped) return skip('api.auth-challenge', res.skipped);
      const fixChallenge = 'Agents read WWW-Authenticate to learn which scope to ask the customer for. The API must answer an unauthenticated request with 401 and, for example, DPoP scope="orders:read".';
      if (res.error) return fail('api.auth-challenge', `GET ${apiOrigin}/orders ${outcome(res)}`, 'Check the API (see api.health).');
      if (res.status === 200) return fail('api.auth-challenge', `GET ${apiOrigin}/orders answers 200 with no credentials: orders are readable without signing in`, 'The API must verify the caller before every protected route. Check the verification middleware and that no test or development opt-in (POPPY_TEST_AGENT, CARTS_API_DEV_TOOLS) is set on the deployment.');
      if (res.status !== 401) return fail('api.auth-challenge', `GET ${apiOrigin}/orders ${outcome(res)}, expected 401`, res.status === 404 ? 'This check calls GET /orders, the sample API\'s protected route. For another API, make sure the equivalent route answers 401 with a challenge.' : 'The API failed on an unauthenticated request. Check its runtime logs.');
      const scheme = /\b(Bearer|DPoP)\b/i.exec(res.challenge ?? '')?.[1];
      const scope = /\bscope="([^"]+)"/i.exec(res.challenge ?? '')?.[1];
      if (!scheme) return fail('api.auth-challenge', `401 without a Bearer or DPoP challenge in WWW-Authenticate (${JSON.stringify(res.challenge ?? null)})`, fixChallenge);
      if (!scope) return fail('api.auth-challenge', `the ${scheme} challenge does not name a scope (${res.challenge})`, fixChallenge);
      pass('api.auth-challenge', `GET /orders answers 401 with a ${scheme} challenge for ${scope}`);
    });
    tasks.push(async () => {
      const res = await request(`${apiOrigin}/orders`, { headers: { 'poppy-version': '1.0', 'poppy-session': 'garbage' } });
      if (res.skipped) return skip('api.invalid-session', res.skipped);
      const code = res.json?.error;
      if (!res.error && res.status === 400 && code === 'invalid_session') pass('api.invalid-session', 'a garbage Poppy-Session gets 400 invalid_session');
      else fail('api.invalid-session', `a garbage Poppy-Session: ${res.error ? outcome(res) : `answers ${res.status}${code ? ` ${code}` : ''}`}, expected 400 invalid_session`, 'The API must reject a malformed Session JWT with 400 invalid_session before anything else. Check that its Poppy request verification runs ahead of the routes and that the deployment is the current build.');
    });
  }

  const loginIds = ['login.redirect', 'login.authorize'];
  tasks.push(async () => {
    const res = await request(`${store.origin}/auth/login`, { headers: { accept: 'text/html' } });
    if (res.skipped) return skipAll(loginIds, res.skipped);
    if (res.error) {
      fail('login.redirect', `GET /auth/login ${outcome(res)}`, 'Check the storefront (see dns.store, tls.store and poppy.reachable).');
      return skip('login.authorize', 'GET /auth/login did not answer');
    }
    if (res.status >= 500) {
      fail('login.redirect', `GET /auth/login answers ${res.status}: the storefront cannot start a sign-in`, "A 500 here means the SDK or the tenant configuration is broken. The SDK reads the tenant's metadata when it starts a login, so an unreachable tenant (see dns.issuer and issuer.metadata) gives a 500, and so do a wrong or missing AUTH0_DOMAIN, AUTH0_CLIENT_ID, AUTH0_CLIENT_SECRET, AUTH0_SECRET or APP_BASE_URL on the storefront deployment. Fix the tenant first if those checks failed, then read the runtime logs.");
      return skip('login.authorize', 'GET /auth/login did not redirect');
    }
    if (res.status !== 302 && res.status !== 307) {
      fail('login.redirect', `GET /auth/login ${outcome(res)}, expected a 302 or 307 to the issuer's authorize endpoint`, "The sign-in route is not mounted or is shadowed. Check that the SDK middleware handles /auth/login (in this sample, apps/web/proxy.ts) and that nothing redirects it.");
      return skip('login.authorize', 'GET /auth/login did not redirect');
    }
    let target;
    try {
      target = new URL(res.location, store.origin);
    } catch {
      /* no usable Location */
    }
    if (!target) {
      fail('login.redirect', `GET /auth/login answers ${res.status} with no usable Location`, 'Check the storefront logs.');
      return skip('login.authorize', 'GET /auth/login did not redirect');
    }
    loginLocation = target;
    const problems = [];
    const expectedPath = issuerUrl ? `${issuerUrl}authorize` : undefined;
    if (expectedPath ? `${target.origin}${target.pathname}` !== expectedPath : !target.pathname.endsWith('/authorize')) problems.push(`it goes to ${target.origin}${target.pathname}${expectedPath ? `, not ${expectedPath}` : ', which is not an authorize endpoint'}`);
    if (!target.searchParams.get('client_id')) problems.push('there is no client_id');
    const redirectUri = target.searchParams.get('redirect_uri');
    let redirectOrigin;
    try {
      redirectOrigin = new URL(redirectUri).origin;
    } catch {
      /* missing or not a URL */
    }
    if (redirectOrigin !== store.origin) problems.push(`redirect_uri is ${JSON.stringify(redirectUri)}, not on ${store.origin}`);
    if (problems.length) {
      fail('login.redirect', `GET /auth/login redirects, but ${problems.join('; ')}`, 'Set AUTH0_DOMAIN, AUTH0_CLIENT_ID and APP_BASE_URL on the storefront deployment to the production values (APP_BASE_URL is the store\'s https origin), and redeploy.');
    } else {
      pass('login.redirect', `GET /auth/login redirects (${res.status}) to ${target.origin}${target.pathname} with a client_id and a redirect_uri on the store`);
    }
    await followAuthorize(target);
  });

  /** Follows the authorize URL by hand, up to MAX_REDIRECTS hops, carrying the cookies it sets. */
  async function followAuthorize(start) {
    const issuerHost = start.host;
    const jar = new Map();
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await request(url.href, { headers: { accept: 'text/html', ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}) } });
      if (res.skipped) return skip('login.authorize', res.skipped);
      if (res.error) return fail('login.authorize', `GET ${url.origin}${url.pathname} ${outcome(res)}`, 'The issuer did not answer the authorize request. See dns.issuer, tls.issuer and issuer.metadata.');
      for (const cookie of res.cookies) {
        const [pair] = cookie.split(';');
        const eq = pair.indexOf('=');
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
      if (isRedirect(res) && res.location) {
        let next;
        try {
          next = new URL(res.location, url);
        } catch {
          return fail('login.authorize', `GET ${url.origin}${url.pathname} redirects to ${JSON.stringify(res.location)}, which is not a valid URL`, "Auth0 did not send the browser to a usable address. Check the tenant's Universal Login settings, its custom domain, and the app's Allowed Callback URLs.");
        }
        const error = next.searchParams.get('error');
        if (error) return fail('login.authorize', `Auth0 refused the sign-in request: it redirects to ${next.origin}${next.pathname} with error=${error}${next.searchParams.get('error_description') ? ` (${next.searchParams.get('error_description')})` : ''}`, "Check, on the tenant, that the app's Allowed Callback URLs include <store>/auth/callback, that the client ID belongs to this tenant, and that the API audience exists. The error description names the setting.");
        if (next.host !== issuerHost) return fail('login.authorize', `the authorize request leaves the issuer: it redirects to ${next.origin}${next.pathname} instead of showing a login page`, "Auth0 did not show its login page. Check the tenant's Universal Login settings and the app's configuration (Allowed Callback URLs, the connection enabled for the app).");
        url = next;
        continue;
      }
      if (res.status === 200 && url.host === issuerHost && !/[?&]error=/.test(url.search)) return pass('login.authorize', `the authorize URL reaches ${url.origin}${url.pathname} (200) after ${hop} redirect${hop === 1 ? '' : 's'}`);
      return fail('login.authorize', `the authorize request ends at ${url.origin}${url.pathname}, which ${outcome(res)}${/[?&]error=/.test(url.search) ? ' with an error in the URL' : ''}`, "Auth0 did not show its login page. Check the tenant's status and the app's configuration (client ID, Allowed Callback URLs, enabled connections).");
    }
    return fail('login.authorize', `the authorize request redirects more than ${MAX_REDIRECTS} times`, "A redirect loop between the issuer and another host. Check the tenant's custom domain and Universal Login settings.");
  }

  await pool(tasks);

  // 5. What only the combination shows.
  if (local) skip('domain.same-site', 'local test mode');
  else if (!issuerUrl) skip('domain.same-site', 'poppy.json has no usable issuer');
  else {
    const issuerHost = new URL(issuerUrl).host;
    const [a, b] = [registrableDomain(store.host), registrableDomain(issuerHost)];
    if (a === b) pass('domain.same-site', `${store.host} and ${issuerHost} share ${a}`);
    else fail('domain.same-site', `the store (${store.host}, on ${a}) and the issuer (${issuerHost}, on ${b}) do not share a registrable domain`, `The Poppy Playground follows the browser join only within one. Put the tenant on a custom domain under the store's domain (for example auth.${a}) and use it as AUTH0_DOMAIN.`);
  }

  const sources = [];
  if (issuer) sources.push(['poppy.json', issuer]);
  if (loginLocation) sources.push(['the /auth/login redirect', `${loginLocation.origin}/`]);
  if (typeof metaIssuer === 'string') sources.push(['the issuer metadata', metaIssuer]);
  if (sources.length < 2) skip('consistency.issuer', 'fewer than two sources of the issuer were available');
  else if (new Set(sources.map(([, value]) => value)).size === 1) pass('consistency.issuer', `${sources.map(([name]) => name).join(', ')} all say ${sources[0][1]}`);
  else fail('consistency.issuer', `the issuer differs: ${sources.map(([name, value]) => `${name} says ${value}`).join('; ')}`, 'One deployment holds two tenants: AUTH0_DOMAIN on the storefront and the issuer in poppy.json disagree, or the tenant reports another domain. Set them to one domain, rewrite poppy.json and redeploy.');

  const checks = CHECKS.map((c) => results.get(c.id) ?? { id: c.id, severity: c.severity, title: c.title, status: 'skip', message: 'skipped: not reached' });
  const count = (status) => checks.filter((c) => c.status === status).length;
  const summary = { passed: count('pass'), warnings: count('warn'), failed: count('fail'), skipped: count('skip') };
  return { ok: summary.failed === 0, store_url: store.origin, api_url: apiOrigin ?? null, issuer: issuer ?? null, checked_at: new Date(now).toISOString(), summary, checks };
}

// ---- Output ----------------------------------------------------------------------------------------------------------

/** The report as a short table: one line per check, then what is wrong and how to fix it for each ✗ and !. */
export function renderTable(report) {
  const width = Math.max(...report.checks.map((c) => c.id.length));
  const lines = [`Live check of ${report.store_url}${report.api_url ? `, API ${report.api_url}` : ''}${report.issuer ? `, issuer ${report.issuer}` : ''}`, ''];
  for (const c of report.checks) lines.push(`${SYMBOL[c.status]} ${c.id.padEnd(width)}  ${c.status === 'fail' || c.status === 'warn' ? c.title : c.message}`);
  const problems = report.checks.filter((c) => c.status === 'fail' || c.status === 'warn');
  if (problems.length) {
    lines.push('', 'Problems', '');
    for (const c of problems) lines.push(`${SYMBOL[c.status]} ${c.id} (${c.severity})`, `    What's wrong: ${c.message}`, `    How to fix:   ${c.fix}`, '');
  } else lines.push('');
  const s = report.summary;
  lines.push(`${s.passed} passed, ${s.warnings} ${s.warnings === 1 ? 'warning' : 'warnings'}, ${s.failed} failed, ${s.skipped} skipped`);
  return lines.join('\n');
}

/** The leading comment block of this file, for --help. */
const HELP = (() => {
  const lines = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1);
  const end = lines.findIndex((line) => !line.startsWith('//'));
  return lines.slice(0, end).join('\n').replace(/^\/\/ ?/gm, '');
})();

/**
 * The command. `internal.local` is for the tests only (see checkLive) and is not a command-line flag.
 * Returns the exit code: 0 no errors, 1 an error, 2 bad usage.
 */
export async function run({ argv, stdout = process.stdout, stderr = process.stderr, internal = {} }) {
  const wantsJson = argv.includes('--json');
  const usage = (message) => {
    if (wantsJson) stdout.write(`${JSON.stringify({ ok: false, error: message, checks: [] }, null, 2)}\n`);
    else stderr.write(`${message}\nFIX: Run node scripts/check-live.mjs --help.\n`);
    return 2;
  };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { json: { type: 'boolean' }, timeout: { type: 'string' }, api: { type: 'string' }, help: { type: 'boolean' } } });
  } catch (err) {
    return usage(err.message.split('. To specify')[0]);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    stdout.write(`${HELP}\n`);
    return 0;
  }
  if (positionals.length !== 1) return usage('Give the store URL: node scripts/check-live.mjs <store-url> [--json] [--timeout 10000] [--api <api-url>]');
  const local = Boolean(internal.local);
  const storeArg = parseOrigin(positionals[0], { local });
  if (storeArg.error) return usage(storeArg.error);
  let apiUrl;
  if (values.api !== undefined) {
    const apiArg = parseOrigin(values.api, { local });
    if (apiArg.error) return usage(`--api: ${apiArg.error}`);
    apiUrl = apiArg.url.origin;
  }
  const timeout = values.timeout === undefined ? DEFAULT_TIMEOUT_MS : Number(values.timeout);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120_000) return usage(`--timeout must be a number of milliseconds from 1 to 120000, got "${values.timeout}".`);

  let report;
  try {
    report = await checkLive({ storeUrl: storeArg.url.origin, apiUrl, timeout, local, deps: internal.deps });
  } catch (err) {
    const message = `The check itself failed: ${err.message}`;
    if (wantsJson) stdout.write(`${JSON.stringify({ ok: false, error: message, checks: [] }, null, 2)}\n`);
    else stderr.write(`${message}\n`);
    return 1;
  }
  stdout.write(`${values.json ? JSON.stringify(report, null, 2) : renderTable(report)}\n`);
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run({ argv: process.argv.slice(2) });
}
