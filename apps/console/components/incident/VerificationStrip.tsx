/**
 * The verification strip — DESIGN_SYSTEM.md §7.8.
 *
 * Three probes in a row, all visibly present before they run so a missing
 * probe is obvious. The third is labelled "fast quality", never "eval": the
 * live loop runs 3 deterministic cases (FR-07) and never the 40-case research
 * evaluator (FR-07a), and calling it "eval" would imply a run that is not
 * happening.
 *
 * THE SLO WINDOW PROBE IS NOT IMPLEMENTED. It renders as permanently pending
 * with a title saying so, because that is the truth: fast verification ships
 * two of the three FR-07 probes and the window probe lands in P6. Hiding it
 * would make a two-probe verification look like a three-probe one.
 */

import { Icon } from "../ui/Icon";
import { ProbePill, sentence } from "../ui/pills";
import type { Incident, Verification } from "@/lib/api";
import { BAR_CELLS, bar } from "@/lib/ascii";

const probeState = (
  value: boolean | null | undefined,
): "pending" | "passed" | "failed" =>
  value === null || value === undefined ? "pending" : value ? "passed" : "failed";

const verificationMissingReason = (incident: Incident): string | null => {
  if (incident.status === "AWAITING_APPROVAL") {
    return "Post-repair verification did not run (awaiting operator decision before executing repair).";
  }
  if (incident.status === "APPROVED") {
    return "Post-repair verification did not run (follow-up run performs execution and verification).";
  }
  if (incident.decision?.verdict === "DENY") {
    return "Post-repair verification did not run (denied by safety gate).";
  }
  if (incident.rca && !incident.rca.approved && !incident.action?.executed && !incident.planned_action) {
    return "Post-repair verification did not run (RCA validation rejected the diagnosis).";
  }
  return null;
};

export function VerificationStrip({
  verification,
  incident,
}: {
  verification: Verification | null;
  incident: Incident | null;
}) {
  const v = verification;
  const corpusUnchanged = incident?.corpus_unchanged ?? null;
  const unwind = incident?.unwind ?? null;
  const reverted = Boolean(incident?.action?.reverted);
  const rollbackVisible = Boolean(unwind || reverted);
  const terminalWithoutVerification =
    !v &&
    Boolean(incident) &&
    incident?.status !== "RUNNING" &&
    incident?.status !== "DETECTED" &&
    incident?.status !== "HEALING";
  const missingReason =
    terminalWithoutVerification && incident
      ? verificationMissingReason(incident)
      : null;

  return (
    <section
      aria-labelledby="verification-heading"
      className="k-card"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--k-space-3)",
        minWidth: 0,
      }}
    >
      <div>
        <p className="k-xs k-faint" style={{ margin: "0 0 2px" }}>
          Step 5 · Outcome &amp; verification
        </p>
        <h3 id="verification-heading">Verification</h3>
      </div>

      {terminalWithoutVerification ? (
        <p className="k-sm k-muted" style={{ margin: 0, overflowWrap: "anywhere" }}>
          {missingReason ?? "No post-repair verification recorded."}
        </p>
      ) : (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--k-space-2)" }}>
          <ProbePill
            label="health"
            state={probeState(v?.health_ok)}
            detail={v?.health_detail || "target /healthz"}
          />
          <ProbePill
            label="SLO window"
            state="pending"
            detail="Not reported as a standalone probe in /v1/incidents VerificationOut; health, fast quality, repair_applied, and scope_respected are recorded."
          />
          <ProbePill
            label="fast quality"
            state={probeState(v?.quality_ok)}
            detail={
              v
                ? `${v.cases.filter((c) => c.passed).length}/${v.cases.length} cases in ${v.total_s}s, budget ${v.budget_s}s`
                : "3 deterministic cases, serial"
            }
          />
        </div>
      )}

      {v && (
        <>
          <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {v.cases.map((c) => (
              <li
                key={c.case_id}
                className="k-sm"
                style={{
                  display: "grid",
                  gridTemplateColumns: "16px auto minmax(0, 1fr) auto",
                  gap: "var(--k-space-2)",
                  alignItems: "center",
                  padding: "3px 0",
                }}
              >
                <span
                  style={{
                    display: "flex",
                    color: c.passed ? "var(--k-risk-low)" : "var(--k-risk-high)",
                  }}
                >
                  <Icon name={c.passed ? "check" : "cross"} />
                </span>
                <span className="k-mono-sm" style={{ overflowWrap: "anywhere" }}>{c.case_id}</span>
                <span className="k-faint k-mono-sm" style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                  keyword {c.keyword_present ? "yes" : "no"} · answered{" "}
                  {c.non_refusal ? "yes" : "no"} · grounded{" "}
                  {c.sources_block ? "yes" : "no"}
                </span>
                <span className="k-mono-sm k-faint">{c.latency_s}s</span>
              </li>
            ))}
          </ul>

          {/* Data-bound ASCII (§7.12 B): the numbers beside the bar are the
              facts; the bar is aria-hidden and only shows the proportion. */}
          {bar(v.total_s, v.budget_s) ? (
            <p className="k-mono-sm k-num" style={{ margin: 0 }}>
              <span aria-hidden="true" className="k-muted">
                {bar(v.total_s, v.budget_s)}
              </span>{" "}
              {v.total_s}s of {v.budget_s}s budget
              {v.within_budget ? "" : ", over budget"}
              <span className="k-faint">
                {" "}
                · one cell is {(v.budget_s / BAR_CELLS).toFixed(1)}s
              </span>
            </p>
          ) : (
            <p className="k-mono-sm k-num k-muted" style={{ margin: 0 }}>
              {v.total_s}s elapsed
              {v.budget_s > 0 ? ` of ${v.budget_s}s budget` : ""}
              {v.within_budget ? "" : ", over budget"}
            </p>
          )}

          <dl
            style={{
              margin: 0,
              display: "grid",
              gridTemplateColumns: "auto minmax(0, 1fr)",
              gap: "4px var(--k-space-3)",
            }}
          >
            {v.repair_applied && (
              <>
                <dt className="k-xs k-faint">repair applied</dt>
                <dd className="k-sm" style={{ margin: 0 }}>
                  {v.repair_applied.ok ? "yes" : "no"} —{" "}
                  <span className="k-muted">{v.repair_applied.detail}</span>
                </dd>
              </>
            )}
            {v.scope_respected && (
              <>
                <dt className="k-xs k-faint">scope respected</dt>
                <dd className="k-sm" style={{ margin: 0 }}>
                  {v.scope_respected.ok ? "yes" : "no"} —{" "}
                  <span className="k-muted">{v.scope_respected.detail}</span>
                </dd>
              </>
            )}
            <dt className="k-xs k-faint">corpus</dt>
            <dd className="k-sm k-mono-sm" style={{ margin: 0 }}>
              {corpusUnchanged === null
                ? "not fingerprinted yet"
                : corpusUnchanged
                  ? `unchanged · ${incident?.corpus_after?.chunks ?? "?"} chunks / ${incident?.corpus_after?.files ?? "?"} files`
                  : "changed, which blocks resolution"}
            </dd>
            {incident?.action?.config_hash_after && (
              <>
                <dt className="k-xs k-faint">final config hash</dt>
                <dd className="k-sm k-mono-sm" style={{ margin: 0 }}>
                  {incident.action.config_hash_after}
                </dd>
              </>
            )}
          </dl>
        </>
      )}

      {rollbackVisible && (
        <div
          aria-labelledby="rollback-heading"
          style={{
            padding: "var(--k-space-3)",
            borderRadius: "var(--k-radius-sm)",
            background: "var(--k-surface-sunken)",
            border: `1px solid ${
              unwind?.clean
                ? "var(--k-state-rolledback)"
                : unwind
                  ? "var(--k-risk-high)"
                  : "var(--k-risk-med)"
            }`,
            display: "flex",
            flexDirection: "column",
            gap: "var(--k-space-2)",
            minWidth: 0,
          }}
        >
          <h4
            id="rollback-heading"
            className="k-xs"
            style={{
              margin: 0,
              display: "flex",
              alignItems: "center",
              gap: 8,
              fontWeight: 600,
              color: unwind?.clean
                ? "var(--k-state-rolledback)"
                : unwind
                  ? "var(--k-risk-high)"
                  : "var(--k-risk-med)",
            }}
          >
            <Icon
              name={
                unwind?.clean
                  ? "check"
                  : unwind && unwind.restored === 0
                    ? "cross"
                    : "shield-alert"
              }
            />
            {unwind?.clean
              ? "Automatic rollback confirmed"
              : unwind
                ? unwind.restored > 0
                  ? "Automatic rollback incomplete"
                  : "Automatic rollback failed"
                : "Inverse ran (rollback unverified)"}
          </h4>

          {unwind ? (
            <>
              <p className="k-sm" style={{ margin: 0, overflowWrap: "anywhere" }}>
                {unwind.clean
                  ? `${unwind.restored} of ${unwind.attempted} action(s) inverted and verified against the pre-state witness.`
                  : `${unwind.restored} of ${unwind.attempted} action(s) verified restored; prior state is not confirmed.${
                      reverted
                        ? " The inverse ran, but restoration failed verification."
                        : ""
                    }`}
              </p>
              {unwind.failures.length > 0 && (
                <ul
                  className="k-mono-sm"
                  style={{
                    margin: 0,
                    paddingLeft: 18,
                    color: "var(--k-risk-high)",
                  }}
                >
                  {unwind.failures.map((failure, index) => (
                    <li
                      key={`${index}-${failure}`}
                      style={{ overflowWrap: "anywhere" }}
                    >
                      {failure}
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <p className="k-sm k-muted" style={{ margin: 0, overflowWrap: "anywhere" }}>
              The action inverse ran, but no unwind verification record is
              present to confirm prior state restoration.
              {incident?.action?.error ? ` (${incident.action.error})` : ""}
            </p>
          )}
        </div>
      )}

      {incident && (
        <div
          style={{
            paddingTop: "var(--k-space-2)",
            borderTop: "1px solid var(--k-border-subtle)",
            display: "flex",
            flexDirection: "column",
            gap: 2,
          }}
        >
          <h4 className="k-xs k-faint" style={{ margin: 0, fontWeight: 500 }}>
            Outcome
          </h4>
          <p className="k-sm" style={{ margin: 0, overflowWrap: "anywhere" }}>
            <span className="k-faint">Final state </span>
            {/* Sentence case (§3.2): "Resolved", never "RESOLVED". */}
            <strong>{sentence(incident.status)}</strong>
            {incident.outcome ? (
              <span className="k-muted"> · {incident.outcome}</span>
            ) : null}
            {incident.escalation_reason ? (
              <span style={{ color: "var(--k-risk-high)" }}>
                {" "}
                · {incident.escalation_reason}
              </span>
            ) : null}
          </p>
        </div>
      )}
    </section>
  );
}
