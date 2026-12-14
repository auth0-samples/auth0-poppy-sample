// Auth0 Agent Detection configuration for the Express storefront.
//
// Opt-in: when AUTH0_AGENT_DETECTION_SCRIPT_URL and AUTH0_AGENT_DETECTION_PUBLIC_KEY are unset, nothing is loaded and
// pages render with zero third-party scripts. Invalid values fail closed (return null) so a misconfigured environment
// never injects an untrusted script tag.

const PUBLIC_KEY = /^aad_pk_[A-Za-z0-9]{8,64}$/;
const SRI_HASH = /^sha(?:256|384|512)-[A-Za-z0-9+/]{32,128}={0,2}$/;
const UNSAFE_SELECTOR = /[<>"'\r\n]/;

function isAllowedScriptUrl(raw, allowLocalHttp) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') return parsed.toString();
    if (allowLocalHttp && parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Reads and validates the opt-in Agent Detection environment variables.
 * Returns null silently when unset; logs variable names (never values) and fails closed on invalid input.
 */
export function readAgentDetectionConfig(env = process.env) {
  const rawUrl = env.AUTH0_AGENT_DETECTION_SCRIPT_URL?.trim() ?? '';
  const rawKey = env.AUTH0_AGENT_DETECTION_PUBLIC_KEY?.trim() ?? '';
  const rawSri = env.AUTH0_AGENT_DETECTION_SRI?.trim() ?? '';
  const rawBlockTarget = env.AUTH0_AGENT_DETECTION_BLOCK_TARGET?.trim() ?? '';

  if (!rawUrl && !rawKey) return null;

  if (!rawUrl || !rawKey) {
    console.warn('[agent-detection] disabled: both AUTH0_AGENT_DETECTION_SCRIPT_URL and AUTH0_AGENT_DETECTION_PUBLIC_KEY must be set.');
    return null;
  }

  const allowLocalHttp = env.NODE_ENV !== 'production';
  const scriptUrl = isAllowedScriptUrl(rawUrl, allowLocalHttp);
  if (!scriptUrl) {
    console.warn('[agent-detection] disabled: AUTH0_AGENT_DETECTION_SCRIPT_URL must be a valid https URL.');
    return null;
  }

  if (!PUBLIC_KEY.test(rawKey)) {
    console.warn('[agent-detection] disabled: AUTH0_AGENT_DETECTION_PUBLIC_KEY must match aad_pk_<key>.');
    return null;
  }

  if (rawSri && !SRI_HASH.test(rawSri)) {
    console.warn('[agent-detection] disabled: AUTH0_AGENT_DETECTION_SRI must be a sha256/sha384/sha512 SRI hash.');
    return null;
  }

  if (rawBlockTarget && (rawBlockTarget.length > 128 || UNSAFE_SELECTOR.test(rawBlockTarget))) {
    console.warn('[agent-detection] disabled: AUTH0_AGENT_DETECTION_BLOCK_TARGET must be a valid CSS selector.');
    return null;
  }

  return {
    scriptUrl,
    publicKey: rawKey,
    ...(rawSri ? { sri: rawSri } : {}),
    ...(rawBlockTarget ? { blockTarget: rawBlockTarget } : {}),
  };
}
