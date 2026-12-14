"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { sanitizeVerdict, toAnalyticsPayload } from "@/lib/agent-detection";

interface AadWindowApi {
  result?: () => Promise<unknown>;
  consent?: (granted: boolean) => void;
  navigate?: (path?: string) => void;
  check?: (params: Readonly<Record<string, string | number>>) => Promise<unknown>;
}

declare global {
  interface Window {
    AAD?: AadWindowApi;
    gtag?: (command: "event", eventName: string, params: Record<string, string>) => void;
  }
}

/**
 * Bridges Auth0 Agent Detection with Next.js App Router navigation and analytics:
 *  - Re-evaluates server-configured page policies (such as /checkout) on client-side SPA transitions without
 *    re-running fingerprinting probes.
 *  - Forwards sanitized `aad:result` verdicts to Google Analytics (`gtag`) when present on the host page.
 *
 * Fails open: errors from detection or analytics never surface to shoppers.
 */
export function AgentDetection() {
  const pathname = usePathname();
  const previousPathname = useRef<string | null>(null);
  const reportedEvents = useRef<Set<string>>(new Set());

  useEffect(() => {
    let active = true;

    const reportVerdict = (raw: unknown) => {
      if (!active) return;
      const verdict = sanitizeVerdict(raw);
      if (!verdict || reportedEvents.current.has(verdict.eventId)) return;
      reportedEvents.current.add(verdict.eventId);

      try {
        if (typeof window.gtag === "function") {
          window.gtag("event", "agent_detection", { ...toAnalyticsPayload(verdict) });
        }
      } catch {
        // Analytics failures must not disrupt storefront rendering.
      }
    };

    const onResult = (event: Event) => {
      reportVerdict((event as CustomEvent<unknown>).detail);
    };

    window.addEventListener("aad:result", onResult);

    // If the loader settled before React hydrated, read the resolved verdict once.
    try {
      const pending = window.AAD?.result?.();
      if (pending && typeof pending.then === "function") {
        void pending.then(reportVerdict).catch(() => {});
      }
    } catch {
      // Fail open when AAD is unavailable.
    }

    return () => {
      active = false;
      window.removeEventListener("aad:result", onResult);
    };
  }, []);

  useEffect(() => {
    if (previousPathname.current === null) {
      previousPathname.current = pathname;
      return;
    }
    if (previousPathname.current === pathname) return;
    previousPathname.current = pathname;

    try {
      window.AAD?.navigate?.(pathname);
    } catch {
      // Fail open on route re-evaluation errors.
    }
  }, [pathname]);

  return null;
}
