/**
 * Compact preview of recent control-plane operational logs (`GET /v1/logs`)
 * rendered on the main dashboard with explicit global scope labelling and all
 * four data states (loading, empty, first failure, and retained stale reading).
 */

"use client";

import Link from "next/link";

import { LogEntryTable } from "./LogEntryTable";
import { Empty, RetainedNotice } from "../ui/Page";
import type { LogLine } from "@/lib/api";

const PREVIEW_LIMIT = 4;

export function RecentLogsPreview({
  entries,
  loading,
  failed,
  stale,
  lastReceivedAt,
  onRetry,
  viewingOtherAppLabel = "",
}: {
  entries: LogLine[] | null;
  loading: boolean;
  failed: boolean;
  stale: boolean;
  lastReceivedAt: string;
  onRetry: () => void;
  viewingOtherAppLabel?: string;
}) {
  const rows = entries ? entries.slice(0, PREVIEW_LIMIT) : [];

  return (
    <section
      aria-labelledby="recent-logs-heading"
      aria-busy={entries === null && loading && !failed}
      style={{ display: "flex", flexDirection: "column", gap: "var(--k-space-2)", minWidth: 0 }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: "var(--k-space-2)",
        }}
      >
        <h2 id="recent-logs-heading">Recent operational logs</h2>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "var(--k-space-2)",
          }}
        >
          <span className="k-xs k-faint">Global control-plane scope</span>
          <Link href="/logs" className="k-sm">
            Open all logs
          </Link>
        </div>
      </div>

      {viewingOtherAppLabel && (
        <p className="k-xs k-muted" style={{ margin: 0, overflowWrap: "anywhere" }}>
          Global scope: <span className="k-mono-sm">/v1/logs</span> shows shared control-plane
          entries across runs, not filtered to <strong>{viewingOtherAppLabel}</strong>.
        </p>
      )}

      {stale && entries !== null && (
        <RetainedNotice
          ageIso={lastReceivedAt}
          scope={`newest global control-plane log lines (${entries.length} loaded)`}
          detail="Latest `/v1/logs` refresh failed."
          onRetry={onRetry}
        />
      )}

      {entries === null && loading && !failed ? (
        <Empty>Loading recent operational logs…</Empty>
      ) : entries === null && failed ? (
        <div
          role="alert"
          style={{
            padding: "var(--k-space-2) var(--k-space-3)",
            borderRadius: "var(--k-radius-sm)",
            border: "1px solid var(--k-risk-high)",
            background: "var(--k-risk-high-bg)",
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "var(--k-space-2)",
          }}
        >
          <p className="k-sm" style={{ margin: 0, color: "var(--k-risk-high)" }}>
            Operational logs unavailable while the control plane is unreachable.
          </p>
          <button
            type="button"
            onClick={onRetry}
            className="k-sm"
            style={{
              minHeight: 36,
              padding: "0 var(--k-space-3)",
              borderRadius: "var(--k-radius-sm)",
              border: "1px solid var(--k-risk-high)",
              background: "var(--k-surface)",
              color: "var(--k-text)",
            }}
          >
            Retry now
          </button>
        </div>
      ) : rows.length === 0 ? (
        <Empty>No operational logs recorded in the current global control-plane buffer.</Empty>
      ) : (
        <LogEntryTable
          entries={rows}
          caption="Recent global control-plane operational logs, newest first."
          maxHeight="none"
        />
      )}
    </section>
  );
}
