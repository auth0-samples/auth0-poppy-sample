# Agent Detection and Traffic Control

Both storefronts (`apps/web` and `apps/web-express`) include an opt-in integration for Auth0 Agent Detection alongside Poppy. When unconfigured, no detection script is loaded and no detection requests are made.

## 1. Enable detection on the storefront

Add the script URL and publishable key from your Auth0 tenant to `.env.local` and restart `npm run dev`:

```env
AUTH0_AGENT_DETECTION_SCRIPT_URL=https://<your-detection-host>/v1/a-<hash>.js
AUTH0_AGENT_DETECTION_PUBLIC_KEY=aad_pk_<your_key>

# Optional: pin the loader script with Subresource Integrity
AUTH0_AGENT_DETECTION_SRI=sha384-<hash>

# Optional: hide a specific container instead of replacing the page on block
AUTH0_AGENT_DETECTION_BLOCK_TARGET=#auth0-login-widget
```

Both storefronts validate these variables on the server and fail closed if a value is malformed:

- `AUTH0_AGENT_DETECTION_SCRIPT_URL` must be an `https://` URL (`http://localhost` and `http://127.0.0.1` are accepted outside `NODE_ENV=production`).
- `AUTH0_AGENT_DETECTION_PUBLIC_KEY` must match `aad_pk_<key>`.
- `AUTH0_AGENT_DETECTION_SRI`, when set, adds `integrity` and `crossorigin="anonymous"` to the `<script>` tag.

## 2. Try a `/checkout` allow/block policy

Because the Next.js storefront uses client-side navigation (`<Link>`), [`apps/web/app/components/AgentDetection.tsx`](../apps/web/app/components/AgentDetection.tsx) calls `window.AAD.navigate(pathname)` on route transitions so page policies re-evaluate without re-running browser probes. The Express storefront reloads on each route and evaluates `/checkout` on page load.

To test a checkout traffic-control policy:

1. In your Auth0 tenant, configure an allowlist for your storefront origin and add a page policy matching `/checkout*` with action `block` for undeclared or fingerprinted agents. Start the policy in **`monitor`** mode.
2. Open the storefront in a browser, add an item to your cart, and navigate to `/checkout`.
3. Open `/debug` on the Next.js storefront to inspect the sanitized client-side verdict (`eventId`, `category`, `agent`, `action`) under **Agent detection**. Server verdict tokens are never shown on `/debug`.
4. Switch the policy from **`monitor`** to **`enforce`** in Auth0 without redeploying the store. Navigating to `/checkout` as a matched agent triggers enforcement while human shoppers continue uninterrupted. If the detection service is unreachable, the storefront fails open.

## 3. Hide the Auth0 Universal Login / ACUL widget on block

To enforce detection on Auth0 Universal Login or Advanced Customizations for Universal Login (ACUL) without replacing the full page shell, include the pinned script with `data-block-target` in your Universal Login page template or ACUL `head_tags`:

```html
<script
  async
  src="https://<your-detection-host>/v1/a-<hash>.js"
  integrity="sha384-<hash>"
  crossorigin="anonymous"
  data-key="aad_pk_<your_key>"
  data-block-target="#auth0-login-widget"
></script>
```

When a policy returns `block` on the login prompt, only the targeted widget container is hidden.

## 4. Forward verdicts to Google Analytics

Both storefronts listen for the `aad:result` `CustomEvent` dispatched by the loader and forward non-PII verdict fields to `window.gtag` when Google Analytics is present on the page:

```javascript
window.addEventListener('aad:result', ({ detail }) => {
  if (!detail || typeof window.gtag !== 'function') return;
  window.gtag('event', 'agent_detection', {
    category: detail.category,
    agent_key: detail.agent?.key ?? 'unknown',
    confidence: detail.agent?.confidence ?? 'none',
    action: detail.action,
    event_id: detail.eventId,
  });
});
```

## Integration files

| File | Responsibility |
|---|---|
| [`apps/web/lib/agent-detection.ts`](../apps/web/lib/agent-detection.ts) | Validate env vars, strip tokens from verdicts, and format analytics payloads |
| [`apps/web/app/layout.tsx`](../apps/web/app/layout.tsx) | Inject the `<script async>` tag when configured |
| [`apps/web/app/components/AgentDetection.tsx`](../apps/web/app/components/AgentDetection.tsx) | Call `window.AAD.navigate(pathname)` on SPA route changes and forward `aad:result` to `gtag` |
| [`apps/web/app/components/debug/AgentDetectionDebug.tsx`](../apps/web/app/components/debug/AgentDetectionDebug.tsx) | Display the sanitized verdict on `/debug` |
| [`apps/web-express/src/agent-detection.js`](../apps/web-express/src/agent-detection.js) | Express storefront env validation |
| [`apps/web-express/src/views.js`](../apps/web-express/src/views.js) | Express `<head>` script injection and `aad:result` analytics listener |
