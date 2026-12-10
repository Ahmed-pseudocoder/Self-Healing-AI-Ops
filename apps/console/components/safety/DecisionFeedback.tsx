/**
 * Persistent decision feedback rendered outside ApprovalPanel so approval and
 * rejection outcomes remain visible after the panel unmounts or the operator
 * switches to another incident.
 */

"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";

import { Icon, type IconName } from "../ui/Icon";

export type DecisionOutcome =
  | {
      incidentId: string;
      kind: "approved";
      runId: string;
    }
  | {
      incidentId: string;
      kind: "rejected";
    }
  | {
      incidentId: string;
      kind: "reconciled";
      status: string;
      detail: string;
      runId?: string;
    }
  | {
      incidentId: string;
      kind: "conflict" | "uncertain" | "error";
      attempted: "approve" | "reject";
      detail: string;
      awaitingStill?: boolean | null;
      // performance.now() when the status READ behind this began. The
      // dashboard drops a reply whose read started before one it has already
      // applied for the same incident, so a slow reply cannot undo a newer one.
      readStartedAt?: number;
    };

function toneFor(outcome: DecisionOutcome): {
  icon: IconName;
  fg: string;
  bg: string;
  border: string;
  title: string;
} {
  switch (outcome.kind) {
    case "approved":
      return {
        icon: "check",
        fg: "var(--k-risk-low)",
        bg: "var(--k-risk-low-bg)",
        border: "var(--k-risk-low)",
        title: `Approval recorded for ${outcome.incidentId}`,
      };
    case "rejected":
      return {
        icon: "ban",
        fg: "var(--k-text)",
        bg: "var(--k-surface-raised)",
        border: "var(--k-border-strong)",
        title: `Refusal recorded for ${outcome.incidentId}`,
      };
    case "reconciled":
      return {
        icon: "info",
        fg: "var(--k-text)",
        bg: "var(--k-surface-raised)",
        border: "var(--k-border-strong)",
        title: `Recorded decision status for ${outcome.incidentId}`,
      };
    case "conflict":
    case "uncertain":
      return {
        icon: "shield-alert",
        fg: "var(--k-risk-med)",
        bg: "var(--k-risk-med-bg)",
        border: "var(--k-risk-med)",
        title:
          outcome.kind === "conflict"
            ? `Decision conflict for ${outcome.incidentId}`
            : `Unconfirmed decision for ${outcome.incidentId}`,
      };
    case "error":
      return {
        icon: "cross",
        fg: "var(--k-risk-high)",
        bg: "var(--k-risk-high-bg)",
        border: "var(--k-risk-high)",
        title: `Decision failed for ${outcome.incidentId}`,
      };
  }
}

export function DecisionFeedback({
  outcome,
  selectedIncidentId,
  checking = false,
  focusOnMount = false,
  suppressLive = false,
  onOpenIncident,
  onCheckStatus,
  onDismiss,
}: {
  outcome: DecisionOutcome;
  selectedIncidentId?: string;
  checking?: boolean;
  focusOnMount?: boolean;
  suppressLive?: boolean;
  onOpenIncident?: (incidentId: string) => void;
  onCheckStatus?: (incidentId: string) => void;
  onDismiss?: (incidentId: string) => void;
}) {
  const cardRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focusOnMount) return;
    if (selectedIncidentId && selectedIncidentId !== outcome.incidentId) return;
    const active = document.activeElement;
    const insideSamePanel =
      active instanceof Element &&
      Boolean(active.closest(`[data-approval-panel-for="${outcome.incidentId}"]`));
    const lostToDocument =
      !active || active === document.body || active === document.documentElement;
    if (lostToDocument || insideSamePanel) {
      cardRef.current?.focus();
    }
  }, [focusOnMount, selectedIncidentId, outcome.incidentId]);

  const tone = toneFor(outcome);
  const forOtherIncident =
    Boolean(selectedIncidentId) && selectedIncidentId !== outcome.incidentId;
  const isAlert =
    outcome.kind === "conflict" ||
    outcome.kind === "uncertain" ||
    outcome.kind === "error";

  const summaryText = (() => {
    switch (outcome.kind) {
      case "approved":
        return `Approved plan for ${outcome.incidentId}; follow-up run started as ${outcome.runId}.`;
      case "rejected":
        return `Refusal recorded for ${outcome.incidentId}. The proposed plan was not executed and the incident was escalated.`;
      case "reconciled":
        return `${outcome.incidentId} status is ${outcome.status}.${outcome.detail ? ` ${outcome.detail}` : ""}`;
      case "conflict":
      case "uncertain":
      case "error":
        return outcome.detail;
    }
  })();

  const linkedRunId =
    outcome.kind === "approved"
      ? outcome.runId
      : outcome.kind === "reconciled"
        ? outcome.runId
        : undefined;

  return (
    <section
      ref={cardRef}
      tabIndex={-1}
      role={isAlert ? "alert" : "status"}
      aria-live={isAlert ? "assertive" : suppressLive ? "off" : "polite"}
      aria-label={`Decision update for ${outcome.incidentId}`}
      className="k-card"
      style={{
        borderColor: tone.border,
        background: tone.bg,
        display: "flex",
        flexDirection: "column",
        gap: "var(--k-space-2)",
        minWidth: 0,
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
            alignItems: "center",
            gap: 8,
            fontWeight: 600,
            color: tone.fg,
          }}
        >
          <Icon name={tone.icon} />
          {tone.title}
        </p>
        {onDismiss && (
          <button
            type="button"
            onClick={() => onDismiss(outcome.incidentId)}
            aria-label={`Dismiss update for ${outcome.incidentId}`}
            className="k-xs"
            style={{
              minHeight: 40,
              padding: "0 var(--k-space-3)",
              borderRadius: "var(--k-radius-sm)",
              border: "1px solid var(--k-border)",
              background: "var(--k-surface)",
              color: "var(--k-text-muted)",
              flexShrink: 0,
            }}
          >
            Dismiss
          </button>
        )}
      </div>

      {forOtherIncident && (
        <p className="k-xs k-muted" style={{ margin: 0 }}>
          Update is for <span className="k-mono-sm">{outcome.incidentId}</span>{" "}
          (currently inspecting{" "}
          <span className="k-mono-sm">{selectedIncidentId}</span>).
        </p>
      )}

      <p
        className="k-sm"
        style={{ margin: 0, color: "var(--k-text)", overflowWrap: "anywhere" }}
      >
        {summaryText}
      </p>

      {(linkedRunId ||
        (onCheckStatus &&
          (outcome.kind === "uncertain" ||
            outcome.kind === "conflict" ||
            outcome.kind === "error"))) && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "var(--k-space-2)",
          }}
        >
          {linkedRunId && (
            <Link
              href={`/?incident=${encodeURIComponent(linkedRunId)}`}
              onClick={() => onOpenIncident?.(linkedRunId)}
              className="k-sm"
              style={{
                minHeight: 40,
                padding: "0 var(--k-space-3)",
                borderRadius: "var(--k-radius-md)",
                border: "1px solid var(--k-border-strong)",
                background: "var(--k-surface)",
                color: "var(--k-text)",
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                textDecoration: "none",
              }}
            >
              Open follow-up run {linkedRunId}
            </Link>
          )}
          {onCheckStatus &&
            (outcome.kind === "uncertain" ||
              outcome.kind === "conflict" ||
              outcome.kind === "error") && (
              <button
                type="button"
                disabled={checking}
                onClick={() => onCheckStatus(outcome.incidentId)}
                className="k-sm"
                style={{
                  minHeight: 40,
                  padding: "0 var(--k-space-3)",
                  borderRadius: "var(--k-radius-md)",
                  border: "1px solid var(--k-border-strong)",
                  background: "var(--k-surface)",
                  color: "var(--k-text)",
                }}
              >
                {checking ? "Checking status…" : `Check status for ${outcome.incidentId}`}
              </button>
            )}
        </div>
      )}
    </section>
  );
}
