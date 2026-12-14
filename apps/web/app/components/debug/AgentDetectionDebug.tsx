"use client";

import { useEffect, useState } from "react";
import { sanitizeVerdict, type AgentDetectionVerdict } from "@/lib/agent-detection";
import { CodeBlock } from "./CodeBlock";
import { KeyValueList } from "./KeyValueList";

type VerdictState =
  | { status: "waiting" }
  | { status: "ready"; verdict: AgentDetectionVerdict }
  | { status: "unavailable" };

/**
 * Displays the live client-side Agent Detection verdict on /debug.
 * Tokens (`vt`, `vj`) are stripped by `sanitizeVerdict` so tokens are never shown.
 */
export function AgentDetectionDebug({ configured }: { configured: boolean }) {
  const [state, setState] = useState<VerdictState>({ status: "waiting" });

  useEffect(() => {
    if (!configured) return;
    let active = true;

    const apply = (raw: unknown) => {
      if (!active) return;
      const verdict = sanitizeVerdict(raw);
      if (verdict) setState({ status: "ready", verdict });
    };

    const onResult = (event: Event) => {
      apply((event as CustomEvent<unknown>).detail);
    };

    window.addEventListener("aad:result", onResult);

    try {
      const pending = window.AAD?.result?.();
      if (pending && typeof pending.then === "function") {
        void pending
          .then((raw) => {
            if (!active) return;
            const verdict = sanitizeVerdict(raw);
            setState(verdict ? { status: "ready", verdict } : { status: "unavailable" });
          })
          .catch(() => {
            if (active) setState({ status: "unavailable" });
          });
      }
    } catch {
      setState({ status: "unavailable" });
    }

    return () => {
      active = false;
      window.removeEventListener("aad:result", onResult);
    };
  }, [configured]);

  if (!configured) {
    return (
      <section aria-labelledby="agent-detection" className="panel">
        <h2 id="agent-detection">Agent detection</h2>
        <KeyValueList
          rows={[
            {
              label: "Status",
              value: "Not configured",
              copy: false,
              note: (
                <>
                  Optional. Set <code>AUTH0_AGENT_DETECTION_SCRIPT_URL</code> and{" "}
                  <code>AUTH0_AGENT_DETECTION_PUBLIC_KEY</code> to enable.
                </>
              )
            }
          ]}
        />
      </section>
    );
  }

  return (
    <section aria-labelledby="agent-detection" className="panel">
      <h2 id="agent-detection">Agent detection</h2>
      {state.status === "ready" ? (
        <CodeBlock label="window.AAD.result()" data={state.verdict} />
      ) : (
        <KeyValueList
          rows={[
            {
              label: "Status",
              value: state.status === "waiting" ? "Waiting for verdict..." : "No verdict (failed open)",
              copy: false
            }
          ]}
        />
      )}
    </section>
  );
}
