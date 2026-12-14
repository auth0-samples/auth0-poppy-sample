// Auth0 Agent Detection configuration and client-side verdict helpers.
//
// Opt-in: when AUTH0_AGENT_DETECTION_SCRIPT_URL and AUTH0_AGENT_DETECTION_PUBLIC_KEY are unset, nothing is loaded and
// the storefront makes no detection requests. Invalid values fail closed (return null) so a misconfigured environment
// never injects an untrusted script tag.

export interface AgentDetectionConfig {
  scriptUrl: string;
  publicKey: string;
  sri?: string;
  blockTarget?: string;
}

export interface AgentDetectionAgent {
  key: string;
  name: string;
  confidence: string;
}

export interface AgentDetectionMessage {
  title: string;
  body: string;
}

/**
 * Sanitized detection verdict safe to display in /debug or forward to analytics.
 * Omits server tokens (`vt`, `vj`) so tokens are never rendered or logged.
 */
export interface AgentDetectionVerdict {
  eventId: string;
  category: string;
  agent: AgentDetectionAgent | null;
  action: "allow" | "warn" | "block" | "challenge";
  message: AgentDetectionMessage | null;
}

export interface AgentDetectionAnalyticsPayload {
  category: string;
  agent_key: string;
  confidence: string;
  action: AgentDetectionVerdict["action"];
  event_id: string;
}

const PUBLIC_KEY = /^aad_pk_[A-Za-z0-9]{8,64}$/;
const SRI_HASH = /^sha(?:256|384|512)-[A-Za-z0-9+/]{32,128}={0,2}$/;
const UNSAFE_SELECTOR = /[<>"'\r\n]/;
const VALID_ACTIONS = new Set<AgentDetectionVerdict["action"]>(["allow", "warn", "block", "challenge"]);

function isAllowedScriptUrl(raw: string, allowLocalHttp: boolean): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return parsed.toString();
    if (allowLocalHttp && parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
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
export function readAgentDetectionConfig(
  env: Record<string, string | undefined> = process.env
): AgentDetectionConfig | null {
  const rawUrl = env.AUTH0_AGENT_DETECTION_SCRIPT_URL?.trim() ?? "";
  const rawKey = env.AUTH0_AGENT_DETECTION_PUBLIC_KEY?.trim() ?? "";
  const rawSri = env.AUTH0_AGENT_DETECTION_SRI?.trim() ?? "";
  const rawBlockTarget = env.AUTH0_AGENT_DETECTION_BLOCK_TARGET?.trim() ?? "";

  if (!rawUrl && !rawKey) return null;

  if (!rawUrl || !rawKey) {
    console.warn("[agent-detection] disabled: both AUTH0_AGENT_DETECTION_SCRIPT_URL and AUTH0_AGENT_DETECTION_PUBLIC_KEY must be set.");
    return null;
  }

  const allowLocalHttp = env.NODE_ENV !== "production";
  const scriptUrl = isAllowedScriptUrl(rawUrl, allowLocalHttp);
  if (!scriptUrl) {
    console.warn("[agent-detection] disabled: AUTH0_AGENT_DETECTION_SCRIPT_URL must be a valid https URL.");
    return null;
  }

  if (!PUBLIC_KEY.test(rawKey)) {
    console.warn("[agent-detection] disabled: AUTH0_AGENT_DETECTION_PUBLIC_KEY must match aad_pk_<key>.");
    return null;
  }

  if (rawSri && !SRI_HASH.test(rawSri)) {
    console.warn("[agent-detection] disabled: AUTH0_AGENT_DETECTION_SRI must be a sha256/sha384/sha512 SRI hash.");
    return null;
  }

  if (rawBlockTarget && (rawBlockTarget.length > 128 || UNSAFE_SELECTOR.test(rawBlockTarget))) {
    console.warn("[agent-detection] disabled: AUTH0_AGENT_DETECTION_BLOCK_TARGET must be a valid CSS selector.");
    return null;
  }

  return {
    scriptUrl,
    publicKey: rawKey,
    ...(rawSri ? { sri: rawSri } : {}),
    ...(rawBlockTarget ? { blockTarget: rawBlockTarget } : {})
  };
}

/**
 * Extracts only non-secret, display-safe fields from a raw `aad:result` / `AAD.result()` verdict.
 */
export function sanitizeVerdict(raw: unknown): AgentDetectionVerdict | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.eventId !== "string" || typeof record.category !== "string" || typeof record.action !== "string") {
    return null;
  }

  const action: AgentDetectionVerdict["action"] = VALID_ACTIONS.has(record.action as AgentDetectionVerdict["action"])
    ? (record.action as AgentDetectionVerdict["action"])
    : "allow";

  let agent: AgentDetectionAgent | null = null;
  if (record.agent && typeof record.agent === "object" && !Array.isArray(record.agent)) {
    const a = record.agent as Record<string, unknown>;
    if (typeof a.key === "string" && typeof a.name === "string" && typeof a.confidence === "string") {
      agent = { key: a.key, name: a.name, confidence: a.confidence };
    }
  }

  let message: AgentDetectionMessage | null = null;
  if (record.message && typeof record.message === "object" && !Array.isArray(record.message)) {
    const m = record.message as Record<string, unknown>;
    if (typeof m.title === "string" && typeof m.body === "string") {
      message = { title: m.title, body: m.body };
    }
  }

  return {
    eventId: record.eventId,
    category: record.category,
    agent,
    action,
    message
  };
}

/**
 * Formats a sanitized verdict into non-PII event parameters for Google Analytics (`gtag`).
 */
export function toAnalyticsPayload(verdict: AgentDetectionVerdict): AgentDetectionAnalyticsPayload {
  return {
    category: verdict.category,
    agent_key: verdict.agent?.key ?? "unknown",
    confidence: verdict.agent?.confidence ?? "none",
    action: verdict.action,
    event_id: verdict.eventId
  };
}
