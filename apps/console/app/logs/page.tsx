/**
 * Logs — the control plane's own log and its errors (ADR 0029), and the
 * target app's log with its users' questions and answers removed (ADR 0031).
 *
 * Moved from the observability page, unchanged in what it reads. In-process
 * and bounded: a restart clears it. The durable record of what Kavach did is
 * the hash-chained audit trail, not this.
 */

"use client";

import { useState } from "react";

import {
  Empty,
  Page,
  RetainedNotice,
  Section,
  Unreachable,
  UNREACHABLE,
} from "@/components/ui/Page";
import { api, type LogLine } from "@/lib/api";
import { usePolled, useSystem } from "@/lib/live";

const LEVEL_COLOR: Record<string, string> = {
  critical: "var(--k-state-escalated)",
  error: "var(--k-state-escalated)",
  warning: "var(--k-risk-med)",
  info: "var(--k-text-muted)",
  debug: "var(--k-text-muted)",
};

const loadLogs = () => api.GET("/v1/logs", { params: { query: { limit: 300 } } });
const loadTargetLogs = () =>
  api.GET("/v1/target-logs", { params: { query: { limit: 300 } } });
const PROBLEM = /ERROR|Traceback|Error|Failed|timed out|Cannot connect/;

export default function LogsPage() {
  const { system } = useSystem();
  const logsQuery = usePolled(loadLogs, 5_000);
  const targetQuery = usePolled(loadTargetLogs, 5_000);
  const targetLines: string[] = targetQuery.data ?? [];
  const [warningsOnly, setWarningsOnly] = useState(false);

  const logs: LogLine[] = logsQuery.data ?? [];
  const shown = warningsOnly
    ? logs.filter((r) => ["warning", "error", "critical"].includes(r.level))
    : logs;
  const exceptions = logs.filter(
    (r) => r.exception || r.level === "error" || r.level === "critical",
  );
  const firstFail =
    (logsQuery.failed && logsQuery.data === null) ||
    (targetQuery.failed && targetQuery.data === null);

  const retryAll = (): void => {
    logsQuery.refresh();
    targetQuery.refresh();
  };

  return (
    <Page
      system={system}
      current="/logs"
      title="Logs"
      intro="Kavach's own structured log and its errors, then the target app's log, newest first. A restart clears Kavach's log; the audit trail is the durable record of what Kavach did."
    >
      <Unreachable message={firstFail ? UNREACHABLE : ""} onRetry={retryAll} />

      <Section
        title="Errors"
        hint="Errors and tracebacks from the control plane itself. Not the same as an escalated incident, which is Kavach deciding not to act."
      >
        {logsQuery.data === null && logsQuery.loading && !logsQuery.failed ? (
          <Empty>Loading control-plane errors…</Empty>
        ) : logsQuery.data === null && logsQuery.failed ? (
          <Empty>Control-plane errors unavailable while the API is unreachable.</Empty>
        ) : exceptions.length === 0 ? (
          <Empty>No errors recorded since the control plane started.</Empty>
        ) : (
          <ul
            style={{
              listStyle: "none",
              margin: 0,
              padding: 0,
              display: "grid",
              gridTemplateColumns: "minmax(0, 1fr)",
              gap: "var(--k-space-2)",
            }}
          >
            {exceptions.slice(0, 20).map((r, i) => (
              <li
                key={`${r.at}-${i}`}
                style={{
                  minWidth: 0,
                  padding: "var(--k-space-3)",
                  border: "1px solid var(--k-border)",
                  borderLeft: "2px solid var(--k-state-escalated)",
                  borderRadius: "var(--k-radius-sm)",
                }}
              >
                <div className="k-mono k-sm" style={{ overflowWrap: "anywhere" }}>
                  <span className="k-muted">{r.at}</span> {r.event}
                  {r.incident_id && <span className="k-muted"> · {r.incident_id}</span>}
                </div>
                {r.detail && (
                  <p
                    className="k-sm k-muted"
                    style={{ margin: "4px 0 0", overflowWrap: "anywhere" }}
                  >
                    {r.detail}
                  </p>
                )}
                {r.exception && (
                  <pre
                    className="k-mono k-sm k-scroll k-scroll-x"
                    style={{
                      margin: "6px 0 0",
                      maxHeight: 160,
                      overflow: "auto",
                      maxWidth: "100%",
                    }}
                  >
                    {r.exception}
                  </pre>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section
        title="Log"
        hint="Keys that look like credentials are redacted before a line is stored."
        right={
          <button
            type="button"
            onClick={() => setWarningsOnly((on) => !on)}
            aria-pressed={warningsOnly}
            className="k-sm"
            style={{
              minHeight: 40,
              padding: "0 var(--k-space-3)",
              borderRadius: "var(--k-radius-sm)",
              border: "1px solid var(--k-border)",
              background: warningsOnly ? "var(--k-surface-raised)" : "transparent",
              color: "var(--k-text)",
            }}
          >
            {warningsOnly ? "Showing warnings and above" : "Showing everything"}
          </button>
        }
      >
        {logsQuery.stale && logsQuery.data !== null && (
          <RetainedNotice
            ageIso={logsQuery.lastReceivedAt}
            scope={`newest 300 in-memory control-plane log lines (${logs.length} loaded)`}
            detail="Latest `/v1/logs` refresh failed."
            onRetry={logsQuery.refresh}
          />
        )}
        {logsQuery.data === null && logsQuery.loading && !logsQuery.failed ? (
          <Empty>Loading control-plane logs…</Empty>
        ) : logsQuery.data === null && logsQuery.failed ? (
          <Empty>Control-plane log unavailable while the API is unreachable.</Empty>
        ) : shown.length === 0 ? (
          <Empty>
            {warningsOnly
              ? "No warning or error log lines recorded in the current buffer."
              : "Nothing logged yet. The control plane is deliberately quiet, and the audit trail carries the decisions."}
          </Empty>
        ) : (
          <div
            className="k-scroll k-scroll-x"
            style={{
              maxHeight: 520,
              border: "1px solid var(--k-border)",
              borderRadius: "var(--k-radius-sm)",
            }}
          >
            <table className="k-mono k-sm" style={{ width: "100%", borderCollapse: "collapse" }}>
              <caption className="k-sr-only">Control-plane log lines, newest first.</caption>
              <tbody>
                {shown.map((r, i) => (
                  <tr key={`${r.at}-${i}`} style={{ borderBottom: "1px solid var(--k-border)" }}>
                    <td className="k-muted" style={{ padding: "4px 10px", whiteSpace: "nowrap", verticalAlign: "top" }}>
                      {r.at.slice(11, 23) || r.at}
                    </td>
                    <td style={{ padding: "4px 10px", color: LEVEL_COLOR[r.level], whiteSpace: "nowrap", verticalAlign: "top" }}>
                      {r.level}
                    </td>
                    <td style={{ padding: "4px 10px", verticalAlign: "top", overflowWrap: "anywhere", minWidth: 180 }}>
                      {r.event}
                      {r.incident_id && <span className="k-muted"> · {r.incident_id}</span>}
                      {r.detail && <span className="k-muted"> {r.detail}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section
        title="Target app log"
        hint="The target's recent log lines. Users' questions and answers are removed before they leave the target, and routine health checks and metrics scrapes are hidden."
      >
        {targetQuery.stale && targetQuery.data !== null && (
          <RetainedNotice
            ageIso={targetQuery.lastReceivedAt}
            scope={`newest 300 target app log lines (${targetLines.length} loaded)`}
            detail="Latest `/v1/target-logs` refresh failed."
            onRetry={targetQuery.refresh}
          />
        )}
        {targetQuery.data === null && targetQuery.loading && !targetQuery.failed ? (
          <Empty>Loading target app logs…</Empty>
        ) : targetQuery.data === null && targetQuery.failed ? (
          <Empty>Target app logs unavailable while the control plane is unreachable.</Empty>
        ) : targetLines.length === 0 ? (
          <Empty>
            No target log lines. Either the target has been quiet, or Kavach
            cannot reach Docker to read them.
          </Empty>
        ) : (
          <div
            className="k-scroll"
            style={{
              maxHeight: 520,
              border: "1px solid var(--k-border)",
              borderRadius: "var(--k-radius-sm)",
            }}
          >
            <ul
              aria-label="Target app log lines, newest first"
              className="k-mono k-sm"
              style={{ listStyle: "none", margin: 0, padding: 0 }}
            >
              {targetLines.map((line, i) => (
                <li
                  key={`${i}-${line}`}
                  style={{
                    padding: "4px 10px",
                    borderBottom: "1px solid var(--k-border)",
                    color: PROBLEM.test(line) ? "var(--k-state-escalated)" : "var(--k-text-muted)",
                    overflowWrap: "anywhere",
                  }}
                >
                  {line}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>
    </Page>
  );
}
