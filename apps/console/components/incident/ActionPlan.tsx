/**
 * The action plan — DESIGN_SYSTEM.md §7.6.
 *
 * Follows gate decision -> proposal/preparation -> execution/rollback using
 * only fields actually recorded on the incident, never presenting a denied or
 * parked proposal (or incomplete execution) as completed.
 */

import { Icon, type IconName } from "../ui/Icon";
import { RiskBadge, sentence } from "../ui/pills";
import type { Action, Decision, Unwind } from "@/lib/api";

const Row = ({ label, value }: { label: string; value: React.ReactNode }) => (
  <>
    <dt className="k-xs k-faint" style={{ fontWeight: 500 }}>
      {label}
    </dt>
    <dd
      className="k-mono-sm"
      style={{ margin: 0, overflowWrap: "anywhere", minWidth: 0 }}
    >
      {value}
    </dd>
  </>
);

const settingsText = (settings: Action["requested_settings"]): string => {
  const entries = Object.entries(settings ?? {});
  if (entries.length === 0) return "—";
  return entries.map(([key, value]) => `${key}=${String(value)}`).join(" ");
};

function GateDecisionBlock({ decision }: { decision: Decision }) {
  const denied = decision.verdict === "DENY";
  const parked =
    decision.verdict === "REQUIRE_APPROVAL" ||
    decision.verdict === "REQUIRE_SANDBOX";
  const color = denied
    ? "var(--k-risk-high)"
    : parked
      ? "var(--k-state-awaiting)"
      : "var(--k-risk-low)";
  const icon: IconName = denied ? "ban" : parked ? "shield-alert" : "check";

  return (
    <div
      className="k-sunken"
      style={{
        padding: "var(--k-space-2) var(--k-space-3)",
        display: "flex",
        flexDirection: "column",
        gap: 4,
        minWidth: 0,
      }}
    >
      <p
        className="k-xs"
        style={{
          margin: 0,
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          color,
          fontWeight: 600,
        }}
      >
        <Icon name={icon} />
        Gate: {sentence(decision.verdict)}
        {decision.mode ? ` · ${decision.mode} mode` : ""}
      </p>
      {decision.reasons.length > 0 && (
        <ul
          className="k-xs k-muted"
          style={{ margin: 0, paddingLeft: 18, overflowWrap: "anywhere" }}
        >
          {decision.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
      {decision.checks.length > 0 && (
        <details>
          <summary className="k-xs k-faint" style={{ cursor: "pointer", minHeight: 24 }}>
            Safety gate checks ({decision.checks.filter((c) => c.passed).length}/
            {decision.checks.length} passed)
          </summary>
          <ul style={{ margin: "4px 0 0", padding: 0, listStyle: "none" }}>
            {decision.checks.map((check) => (
              <li
                key={check.name}
                className="k-xs"
                style={{ display: "flex", gap: 6, alignItems: "start", padding: "2px 0" }}
              >
                <span
                  style={{
                    color: check.passed ? "var(--k-risk-low)" : "var(--k-risk-high)",
                    marginTop: 2,
                    display: "flex",
                  }}
                >
                  <Icon name={check.passed ? "check" : "cross"} />
                </span>
                <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                  <span className="k-mono-sm">{check.name}</span>{" "}
                  <span className="k-faint">{check.detail}</span>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export function ActionPlan({
  action,
  plannedAction,
  unwind = null,
  decision = null,
  status = "",
  awaitingApproval = false,
}: {
  action: Action | null;
  plannedAction: string | null;
  unwind?: Unwind | null;
  decision?: Decision | null;
  status?: string;
  awaitingApproval?: boolean;
}) {
  const isDenied = decision?.verdict === "DENY";
  const isParked =
    !isDenied &&
    (status === "AWAITING_APPROVAL" ||
      awaitingApproval ||
      (decision?.verdict === "REQUIRE_APPROVAL" && !action?.executed));

  if (!action) {
    const proposalName = plannedAction ?? (decision?.action || "");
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
        <div>
          <p className="k-xs k-faint" style={{ margin: "0 0 2px" }}>
            Step 4 · Suggested fix
          </p>
          <header
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "var(--k-space-2)",
            }}
          >
            <h3>Repair</h3>
            {decision?.risk_tier && <RiskBadge tier={decision.risk_tier} />}
          </header>
        </div>
        {decision && <GateDecisionBlock decision={decision} />}
        <p className="k-sm k-muted" style={{ margin: 0, overflowWrap: "anywhere" }}>
          {isDenied
            ? `Denied by safety gate: ${proposalName || "repair"} was blocked and not executed.`
            : isParked
              ? `Parked for operator approval: ${proposalName || "repair"} was not executed.`
              : proposalName
                ? `Proposed: ${proposalName}. Not executed.`
                : "No repair proposed."}
        </p>
      </div>
    );
  }

  const executionSummary = ((): {
    icon: IconName;
    color: string;
    label: string;
  } => {
    if (isDenied) {
      return {
        icon: "ban",
        color: "var(--k-risk-high)",
        label: "Denied by safety gate — never executed",
      };
    }
    if (isParked) {
      return {
        icon: "pending",
        color: "var(--k-state-awaiting)",
        label: "Prepared and parked for approval — not executed yet",
      };
    }
    const execState = action.executed ? "Executed" : "Execution did not complete";
    if (unwind?.clean) {
      return {
        icon: "check",
        color: "var(--k-state-rolledback)",
        label: action.executed
          ? `Executed, then rolled back and verified (${unwind.restored}/${unwind.attempted})`
          : `Execution did not complete; automatic rollback verified (${unwind.restored}/${unwind.attempted})`,
      };
    }
    if (unwind) {
      const kind = unwind.restored > 0 ? "incomplete" : "failed";
      return {
        icon: "cross",
        color: "var(--k-risk-high)",
        label: `${execState}; automatic unwind ${kind} (${unwind.restored}/${unwind.attempted} verified)`,
      };
    }
    if (action.reverted) {
      return {
        icon: "shield-alert",
        color: "var(--k-risk-med)",
        label: `${execState}; inverse ran (rollback unverified)`,
      };
    }
    if (action.executed) {
      return {
        icon: "check",
        color: "var(--k-risk-low)",
        label: "Executed, with the inverse recorded before the write",
      };
    }
    return {
      icon: "pending",
      color: "var(--k-text-muted)",
      label: "Prepared, not executed",
    };
  })();

  const executedAtDisplay =
    isDenied || isParked || !action.executed
      ? "not executed"
      : action.executed_at || "executed";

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
        <p className="k-xs k-faint" style={{ margin: "0 0 2px" }}>
          Step 4 · Suggested fix &amp; repair plan
        </p>
        <header
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "var(--k-space-2)",
          }}
        >
          <h3 className="k-mono" style={{ overflowWrap: "anywhere" }}>
            {action.action}
          </h3>
          <RiskBadge tier={action.risk_tier} />
        </header>
      </div>

      {decision && <GateDecisionBlock decision={decision} />}

      <dl
        style={{
          margin: 0,
          display: "grid",
          gridTemplateColumns: "auto minmax(0, 1fr)",
          gap: "4px var(--k-space-3)",
          alignItems: "baseline",
        }}
      >
        <Row label="requested" value={settingsText(action.requested_settings)} />
        <Row
          label="undo:"
          value={
            <span className="k-muted">{settingsText(action.inverse_settings)}</span>
          }
        />
        <Row
          label="config hash"
          value={
            <>
              {action.config_hash_before || "—"}
              <span className="k-faint"> → </span>
              {action.config_hash_after || "—"}
            </>
          }
        />
        <Row label="idempotency key" value={action.idempotency_key || "—"} />
        <Row label="executed at" value={executedAtDisplay} />
        {action.restored_files && action.restored_files.length > 0 && (
          <Row label="files" value={action.restored_files.join(", ")} />
        )}
      </dl>

      <p
        className="k-sm"
        style={{
          margin: 0,
          display: "flex",
          gap: 8,
          alignItems: "center",
          color: executionSummary.color,
          overflowWrap: "anywhere",
        }}
      >
        <Icon name={executionSummary.icon} />
        <span>
          {executionSummary.label}
          {action.error ? ` · ${action.error}` : ""}
        </span>
      </p>
      <p className="k-xs k-faint" style={{ margin: 0, overflowWrap: "anywhere" }}>
        Rollback is automatic on verification failure; manual operator-triggered rollback is not exposed by the API.
      </p>
    </div>
  );
}
