/**
 * Accessible toast notification for confirmed approval or rejection decisions.
 *
 * Uses polite live-region announcements without stealing keyboard focus and
 * leaves persistent action links / unresolved warnings to `DecisionFeedback`
 * (whose `aria-live` is suppressed for approved/rejected so AT never announces twice).
 */

"use client";

import { useEffect } from "react";
import Link from "next/link";

import { Icon } from "./Icon";

export type DecisionToastNotice =
  | {
      id: string;
      incidentId: string;
      kind: "approved";
      runId: string;
    }
  | {
      id: string;
      incidentId: string;
      kind: "rejected";
    };

export function DecisionToast({
  toast,
  onOpenIncident,
  onDismiss,
}: {
  toast: DecisionToastNotice | null;
  onOpenIncident?: (incidentId: string) => void;
  onDismiss: () => void;
}) {
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(onDismiss, 8_000);
    return () => clearTimeout(timer);
  }, [toast, onDismiss]);

  if (!toast) return null;

  const isApproved = toast.kind === "approved";
  const fg = isApproved ? "var(--k-risk-low)" : "var(--k-text)";
  const border = isApproved ? "var(--k-risk-low)" : "var(--k-border-strong)";
  const bg = isApproved ? "var(--k-risk-low-bg)" : "var(--k-surface-raised)";
  const message = isApproved
    ? `Approval recorded for ${toast.incidentId}: follow-up run ${toast.runId} started.`
    : `Rejection recorded for ${toast.incidentId}: proposed repair was not executed and the incident was escalated.`;

  return (
    <section
      aria-label="Recent notifications"
      style={{
        position: "fixed",
        right: "var(--k-space-4)",
        bottom: "var(--k-space-4)",
        zIndex: 50,
        maxWidth: "min(380px, calc(100vw - 32px))",
      }}
    >
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="k-card"
        style={{
          borderColor: border,
          background: bg,
          display: "flex",
          flexDirection: "column",
          gap: "var(--k-space-2)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: "var(--k-space-2)",
          }}
        >
          <p
            className="k-sm"
            style={{
              margin: 0,
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              color: fg,
              fontWeight: 600,
              overflowWrap: "anywhere",
            }}
          >
            <Icon name={isApproved ? "check" : "ban"} />
            <span>{message}</span>
          </p>
          <button
            type="button"
            onClick={onDismiss}
            aria-label={`Dismiss notification for ${toast.incidentId}`}
            className="k-xs"
            style={{
              minHeight: 34,
              padding: "0 10px",
              borderRadius: "var(--k-radius-sm)",
              border: "1px solid var(--k-border)",
              background: "var(--k-surface)",
              color: "var(--k-text-muted)",
              flexShrink: 0,
            }}
          >
            Dismiss
          </button>
        </div>

        {toast.kind === "approved" && (
          <div>
            <Link
              href={`/?incident=${encodeURIComponent(toast.runId)}`}
              onClick={() => onOpenIncident?.(toast.runId)}
              className="k-xs"
              style={{
                color: "var(--k-text)",
                fontWeight: 600,
                textDecoration: "underline",
              }}
            >
              Open follow-up run {toast.runId}
            </Link>
          </div>
        )}
      </div>
    </section>
  );
}
