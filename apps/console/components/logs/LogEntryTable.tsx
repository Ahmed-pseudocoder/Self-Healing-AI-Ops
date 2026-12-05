/**
 * Shared control-plane log entry presentation (`LogOut`).
 *
 * Used by both `/logs` and the main dashboard's compact Recent operational
 * logs preview so timestamp, severity, incident tag, and message stay uniform.
 */

import type { LogLine } from "@/lib/api";

export const LOG_LEVEL_COLOR: Record<string, string> = {
  critical: "var(--k-state-escalated)",
  error: "var(--k-state-escalated)",
  warning: "var(--k-risk-med)",
  info: "var(--k-text-muted)",
  debug: "var(--k-text-muted)",
};

export function LogEntryTable({
  entries,
  caption,
  maxHeight = 520,
}: {
  entries: LogLine[];
  caption: string;
  maxHeight?: number | "none";
}) {
  return (
    <div
      className={maxHeight === "none" ? "k-scroll-x" : "k-scroll k-scroll-x"}
      style={{
        maxHeight,
        border: "1px solid var(--k-border)",
        borderRadius: "var(--k-radius-sm)",
      }}
    >
      <table className="k-mono k-sm" style={{ width: "100%", borderCollapse: "collapse" }}>
        <caption className="k-sr-only">{caption}</caption>
        <tbody>
          {entries.map((entry, index) => {
            const levelKey = entry.level ? entry.level.toLowerCase() : "";
            const timestamp = entry.at ? entry.at.slice(11, 23) || entry.at : null;
            const hasMessage = Boolean(entry.event || entry.incident_id || entry.detail);
            return (
              <tr
                key={`${entry.at || "no-ts"}-${index}`}
                style={{ borderBottom: "1px solid var(--k-border)" }}
              >
                {timestamp && (
                  <td
                    className="k-muted"
                    style={{ padding: "4px 10px", whiteSpace: "nowrap", verticalAlign: "top" }}
                  >
                    {timestamp}
                  </td>
                )}
                {entry.level && (
                  <td
                    style={{
                      padding: "4px 10px",
                      color: LOG_LEVEL_COLOR[levelKey] ?? "var(--k-text-muted)",
                      whiteSpace: "nowrap",
                      verticalAlign: "top",
                    }}
                  >
                    {entry.level}
                  </td>
                )}
                {hasMessage && (
                  <td
                    style={{
                      padding: "4px 10px",
                      verticalAlign: "top",
                      overflowWrap: "anywhere",
                      minWidth: 160,
                    }}
                  >
                    {entry.event}
                    {entry.incident_id && <span className="k-muted"> · {entry.incident_id}</span>}
                    {entry.detail && <span className="k-muted"> {entry.detail}</span>}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
