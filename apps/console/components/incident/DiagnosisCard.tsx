/**
 * The diagnosis card — DESIGN_SYSTEM.md §7.5.
 *
 * Confidence is a 5-segment bar with the number beside it, never a hue: a red
 * "low confidence" would collide with high risk (§2.5).
 *
 * THE UNCALIBRATED LABEL IS LOAD-BEARING
 * `confidence` is raw model output. No reliability diagram, no ECE, nothing
 * fitted against observed correctness (ARCHITECTURE.md §6.4). So the number is
 * shown as a number and explicitly marked uncalibrated — it is never rendered
 * as "90% likely to be correct", and the backend states the same thing on the
 * wire via `confidence_is_calibrated: false`.
 *
 * An INSUFFICIENT_EVIDENCE result is not an error state. Styling the system's
 * honesty as a failure would train the operator to distrust it, which is the
 * one behaviour we most want to encourage.
 */

"use client";

import { useState } from "react";

import { Icon } from "../ui/Icon";
import { sentence } from "../ui/pills";
import type { Rca } from "@/lib/api";
import { faultName } from "@/lib/faults";

const SEGMENTS = 5;
const TERMINAL_NO_RCA = new Set(["RESOLVED", "ESCALATED", "APPROVED", "NO_FAULT"]);

function ConfidenceBar({ value }: { value: number }) {
  const filled = Math.round(value * SEGMENTS);
  return (
    <span
      style={{ display: "inline-flex", gap: 3, alignItems: "center" }}
      role="img"
      aria-label={`Model-reported confidence ${value.toFixed(2)} of 1, uncalibrated`}
    >
      {Array.from({ length: SEGMENTS }, (_, index) => (
        <span
          key={index}
          style={{
            width: 18,
            height: 6,
            borderRadius: 2,
            background:
              index < filled
                ? "var(--k-confidence-fill)"
                : "var(--k-confidence-track)",
          }}
        />
      ))}
    </span>
  );
}

export function DiagnosisCard({
  rca,
  onCitationClick,
  availableEvidenceIds,
  incidentStatus = "",
  diagnosedBy = "",
}: {
  rca: Rca | null;
  onCitationClick: (eid: string) => void;
  availableEvidenceIds?: readonly string[];
  incidentStatus?: string;
  diagnosedBy?: string;
}) {
  const [showRuledOut, setShowRuledOut] = useState(false);
  const diagnosis = rca?.diagnosis ?? null;

  if (!rca) {
    const finishedWithoutRca = TERMINAL_NO_RCA.has(incidentStatus);
    return (
      <div className="k-card">
        <h3>Root-cause analysis (RCA)</h3>
        <p className="k-sm k-muted" style={{ margin: "8px 0 0" }}>
          {finishedWithoutRca
            ? `No LLM root-cause analysis was recorded for this run${diagnosedBy ? ` (${diagnosedBy})` : ""}.`
            : "No diagnosis yet. The LLM RCA stage runs after deterministic detection finds a fault, and never before."}
        </p>
      </div>
    );
  }

  if (!diagnosis) {
    const honest = /insufficient|unknown/i.test(rca.error ?? "");
    return (
      <div
        className="k-card"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "var(--k-space-2)",
          minWidth: 0,
        }}
      >
        <h3>Root-cause analysis (RCA)</h3>
        <p
          className="k-sm"
          style={{
            margin: 0,
            color: honest ? "var(--k-text-muted)" : "var(--k-risk-high)",
            display: "flex",
            gap: 8,
            alignItems: "flex-start",
            overflowWrap: "anywhere",
          }}
        >
          <Icon name={honest ? "info" : "cross"} />
          <span>
            {honest
              ? "Not enough evidence to diagnose."
              : rca.error
                ? `RCA error: ${rca.error}`
                : "RCA recorded no diagnosis."}
          </span>
        </p>
        {(rca.model || rca.provider) && (
          <p className="k-xs k-faint" style={{ margin: 0 }}>
            Model: <span className="k-mono-sm">{rca.model || "unknown"}</span>
            {rca.provider ? ` via ${rca.provider}` : ""}
          </p>
        )}
        {rca.evidence_problems.length > 0 && (
          <ul
            className="k-xs k-muted"
            style={{ margin: 0, paddingLeft: 18, overflowWrap: "anywhere" }}
          >
            {rca.evidence_problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  const approved = rca.approved;
  const availableSet = availableEvidenceIds
    ? new Set(availableEvidenceIds)
    : null;
  const missingCitations = availableSet
    ? diagnosis.evidence_ids.filter((eid) => !availableSet.has(eid))
    : [];

  return (
    <div
      className="k-card"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--k-space-3)",
        minWidth: 0,
      }}
    >
      <div>
        {/* Named, because the heading below is the fault itself: with no
            label an operator looking for "the RCA" could not find it. */}
        <p className="k-xs k-faint" style={{ margin: "0 0 2px" }}>
          <span>Step 3 · Diagnosis</span> · <span>Root-cause analysis (RCA)</span>
        </p>
        <h3 style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
          <span className="k-mono">{diagnosis.fault_class}</span>
          <span>{faultName(diagnosis.fault_class, diagnosis.fault_name)}</span>
        </h3>
        <p className="k-sm k-muted" style={{ margin: "4px 0 0", overflowWrap: "anywhere" }}>
          on <span className="k-mono-sm">{diagnosis.service}</span> · diagnosed by{" "}
          <span className="k-mono-sm">{rca.model}</span>
          {rca.provider ? ` (${rca.provider})` : ""} in {rca.latency_s}s
        </p>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: "var(--k-space-3)" }}>
        <ConfidenceBar value={diagnosis.confidence} />
        <span className="k-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
          {diagnosis.confidence.toFixed(2)}
        </span>
      </div>

      <p
        className="k-xs"
        style={{
          margin: 0,
          padding: "var(--k-space-2) var(--k-space-3)",
          background: "var(--k-surface-sunken)",
          borderRadius: "var(--k-radius-sm)",
          color: "var(--k-text-muted)",
          display: "flex",
          gap: 8,
        }}
      >
        <Icon name="info" />
        <span>
          Uncalibrated: the model&apos;s own number, not a measured probability
          of correctness. The gate&apos;s real check is deterministic agreement.
        </span>
      </p>

      <div style={{ minWidth: 0 }}>
        <h4 className="k-xs k-muted" style={{ margin: "0 0 6px", fontWeight: 500 }}>
          Cited evidence
        </h4>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {diagnosis.evidence_ids.map((eid) => {
            const available = !availableSet || availableSet.has(eid);
            if (!available) {
              return (
                <span
                  key={eid}
                  className="k-mono-sm"
                  style={{
                    padding: "3px 8px",
                    minHeight: 24,
                    borderRadius: "var(--k-radius-sm)",
                    border: "1px dashed var(--k-risk-med)",
                    background: "var(--k-risk-med-bg)",
                    color: "var(--k-risk-med)",
                  }}
                >
                  {eid} (unavailable)
                </span>
              );
            }
            return (
              <button
                key={eid}
                type="button"
                onClick={() => onCitationClick(eid)}
                className="k-mono-sm"
                style={{
                  padding: "3px 8px",
                  minHeight: 24,
                  borderRadius: "var(--k-radius-sm)",
                  border: "1px solid var(--k-border-strong)",
                  background: "var(--k-surface-raised)",
                  color: "var(--k-text)",
                }}
              >
                {eid}
              </button>
            );
          })}
        </div>
        {missingCitations.length > 0 && (
          <p className="k-xs" style={{ margin: "6px 0 0", color: "var(--k-risk-med)" }}>
            Missing from payload: {missingCitations.join(", ")} (evidence item unavailable).
          </p>
        )}
      </div>

      {/* Collapsed, like the checks below: at 340px it ran to ~240px and
          pushed the plan and verification off a 720px screen. */}
      {diagnosis.reasoning && (
        <details>
          <summary className="k-xs k-muted" style={{ cursor: "pointer", minHeight: 24 }}>
            Model&apos;s reasoning
          </summary>
          <p
            className="k-sm k-muted"
            style={{ margin: "6px 0 0", overflowWrap: "anywhere" }}
          >
            {diagnosis.reasoning}
          </p>
        </details>
      )}

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 4,
          padding: "var(--k-space-2) var(--k-space-3)",
          borderRadius: "var(--k-radius-sm)",
          background: "var(--k-surface-sunken)",
          minWidth: 0,
        }}
      >
        <p className="k-xs k-muted" style={{ margin: 0 }}>
          Model suggestion:{" "}
          <span className="k-mono-sm" style={{ color: "var(--k-text)" }}>
            {diagnosis.candidate_repair || "none"}
          </span>
        </p>
        <p
          className="k-sm"
          style={{
            margin: 0,
            display: "flex",
            gap: 8,
            alignItems: "center",
            color: approved ? "var(--k-risk-low)" : "var(--k-risk-high)",
            overflowWrap: "anywhere",
          }}
        >
          <Icon name={approved ? "check" : "cross"} />
          <span>
            {approved
              ? `Validation accepted · approved action ${rca.approved_action}`
              : "Validation rejected this diagnosis · nothing was executed"}
          </span>
        </p>
      </div>

      {rca.evidence_problems.length > 0 && (
        <details>
          <summary className="k-xs k-muted" style={{ cursor: "pointer", minHeight: 24 }}>
            Evidence collection notes ({rca.evidence_problems.length})
          </summary>
          <ul
            className="k-xs k-muted"
            style={{ margin: "6px 0 0", paddingLeft: 18, overflowWrap: "anywhere" }}
          >
            {rca.evidence_problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </details>
      )}

      {diagnosis.rejected_alternatives.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowRuledOut((open) => !open)}
            aria-expanded={showRuledOut}
            className="k-xs k-muted"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              background: "none",
              border: "none",
              padding: "4px 0",
              minHeight: 24,
            }}
          >
            <Icon name={showRuledOut ? "chevron-down" : "chevron-right"} />
            Ruled out ({diagnosis.rejected_alternatives.length})
          </button>
          {showRuledOut && (
            <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
              {diagnosis.rejected_alternatives.map((alt) => (
                <li
                  key={alt.fault_class}
                  className="k-sm k-muted"
                  style={{ overflowWrap: "anywhere" }}
                >
                  <span className="k-mono-sm">{alt.fault_class}</span> — {alt.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {rca.validation && (
        <details>
          <summary className="k-xs k-muted" style={{ cursor: "pointer", minHeight: 24 }}>
            Validation checks ({rca.validation.checks.filter((c) => c.passed).length}/
            {rca.validation.checks.length} passed)
          </summary>
          <ul style={{ margin: "6px 0 0", padding: 0, listStyle: "none" }}>
            {rca.validation.checks.map((check) => (
              <li
                key={check.name}
                className="k-sm"
                style={{ display: "flex", gap: 8, alignItems: "start", padding: "2px 0" }}
              >
                <span
                  style={{
                    color: check.passed ? "var(--k-risk-low)" : "var(--k-risk-high)",
                    display: "flex",
                    marginTop: 3,
                  }}
                >
                  <Icon name={check.passed ? "check" : "cross"} />
                </span>
                <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                  <span className="k-mono-sm">{check.name}</span>{" "}
                  <span className="k-muted">{check.detail}</span>
                  <span className="k-sr-only">
                    {check.passed ? " passed" : " failed"}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {!approved && rca.validation?.rejection_reasons.length ? (
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {rca.validation.rejection_reasons.map((reason) => (
            <li
              key={reason}
              className="k-sm"
              style={{ color: "var(--k-risk-high)", overflowWrap: "anywhere" }}
            >
              {sentence(reason)}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
