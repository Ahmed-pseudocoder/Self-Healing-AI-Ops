/**
 * The action plan — DESIGN_SYSTEM.md §7.6.
 *
 * Action name in mono, params as a key/value grid, and the inverse directly
 * beneath prefixed `undo:`. The inverse is NEVER behind a disclosure: the
 * operator's question is "can this be undone", and the answer has to be on
 * screen.
 *
 * The risk tier shown is the one the executor already records. There is no
 * risk engine yet — P6 — so this reports a recorded value and does not compute
 * one, and the console never implies a gate evaluated it.
 */

import { Icon, type IconName } from "../ui/Icon";
import { RiskBadge } from "../ui/pills";
import type { Action, Unwind } from "@/lib/api";

const Row = ({ label, value }: { label: string; value: React.ReactNode }) => (
  <>
    <dt className="k-xs k-faint" style={{ fontWeight: 500 }}>
      {label}
    </dt>
    <dd className="k-mono-sm" style={{ margin: 0, overflowWrap: "anywhere" }}>
      {value}
    </dd>
  </>
);

const settingsText = (settings: Action["requested_settings"]): string => {
  const entries = Object.entries(settings ?? {});
  if (entries.length === 0) return "—";
  return entries.map(([key, value]) => `${key}=${String(value)}`).join(" ");
};

export function ActionPlan({
  action,
  plannedAction,
  unwind = null,
}: {
  action: Action | null;
  plannedAction: string | null;
  unwind?: Unwind | null;
}) {
  if (!action) {
    return (
      <div className="k-card">
        <h3>Repair</h3>
        <p className="k-sm k-muted" style={{ margin: "8px 0 0" }}>
          {plannedAction
            ? `Proposed: ${plannedAction}. Not executed.`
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

  return (
    <div
      className="k-card"
      style={{ display: "flex", flexDirection: "column", gap: "var(--k-space-3)" }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "var(--k-space-2)",
        }}
      >
        <h3 className="k-mono">{action.action}</h3>
        <RiskBadge tier={action.risk_tier} />
      </header>

      <dl
        style={{
          margin: 0,
          display: "grid",
          gridTemplateColumns: "auto 1fr",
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
        <Row label="executed at" value={action.executed_at || "not executed"} />
      </dl>

      <p
        className="k-sm"
        style={{
          margin: 0,
          display: "flex",
          gap: 8,
          alignItems: "center",
          color: executionSummary.color,
        }}
      >
        <Icon name={executionSummary.icon} />
        <span>
          {executionSummary.label}
          {action.error ? ` · ${action.error}` : ""}
        </span>
      </p>
    </div>
  );
}
