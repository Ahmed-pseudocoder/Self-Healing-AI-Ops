/**
 * The incident stream and the history table — DESIGN_SYSTEM.md §7.3, §7.10.
 *
 * A real `<ul>` of `<li>`, not a div soup (§10). The selected row gets
 * `--k-border-strong` and a 2px left bar in its state colour, which is a
 * second, non-colour cue on top of `aria-current`.
 *
 * History is in-memory for P4: `Incident` is a dataclass and there is no
 * database yet, so restarting the control plane empties this. That is the
 * scope the phase was given, not an oversight.
 */

"use client";

import Link from "next/link";

import { LoopRing, ringStage } from "./LoopRing";
import { ICOSAHEDRON } from "../ascii/icosahedron";
import { formatSnapshotAge } from "../ui/Page";
import { StatePill } from "../ui/pills";
import type { IncidentSummary, LoopEvent } from "@/lib/api";
import { BAR_CELLS, bar, seconds } from "@/lib/ascii";
import {
  ALL_APPS,
  RECENT_INCIDENTS_WINDOW,
  partitionIncidents,
  projectKeyFor,
  projectLabelFor,
} from "@/lib/dashboard";
import { faultName } from "@/lib/faults";
import { type LoopStage } from "@/lib/tokens";
import { stateVar } from "@/lib/tokens";

/**
 * "56s" or "7m17s", or "—" when there is no end time. It used to count up to
 * `Date.now()` instead, which only suits a running incident: `resolved_at` is
 * set on RESOLVED alone, so every APPROVED, ESCALATED and NO_FAULT row showed
 * a duration that grew for as long as the page was open.
 */
const duration = (from: string, to: string): string => {
  const s = seconds(from, to);
  if (s === null) return "—";
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
};

export function reachedStages(
  events: LoopEvent[],
  incidentId: string,
): { reached: Set<LoopStage>; failed: Set<LoopStage>; inFlight: boolean } {
  const reached = new Set<LoopStage>();
  const failed = new Set<LoopStage>();
  let inFlight = false;
  for (const event of events) {
    if (incidentId && event.incident_id && event.incident_id !== incidentId) continue;
    const stage = ringStage(event.stage);
    if (!stage) continue;
    reached.add(stage);
    if (event.status === "failed") failed.add(stage);
    // Every stage emits `started` and then `ok` or `failed`, so a stage is in
    // flight exactly when the newest event is a `started`. Latching this on a
    // `started` and only clearing it at `resolve` made the ring rotate from the
    // first event to the last, which would have been a spinner pretending to be
    // progress.
    inFlight = event.status === "started" && event.stage !== "resolve";
  }
  return { reached, failed, inFlight };
}

function IncidentRow({
  incident,
  selected,
  events,
  onSelect,
}: {
  incident: IncidentSummary;
  selected: boolean;
  events: LoopEvent[];
  onSelect: (id: string) => void;
}) {
  const { reached, failed, inFlight } = reachedStages(
    events,
    incident.incident_id,
  );
  const appName = projectLabelFor(projectKeyFor(incident.project));
  return (
    <li>
      <button
        type="button"
        onClick={() => onSelect(incident.incident_id)}
        aria-current={selected ? "true" : undefined}
        style={{
          display: "grid",
          gridTemplateColumns: "20px minmax(0, 1fr)",
          gap: "var(--k-space-3)",
          alignItems: "center",
          width: "100%",
          minHeight: 64,
          padding: "var(--k-space-2) var(--k-space-3)",
          textAlign: "left",
          background: selected ? "var(--k-surface-raised)" : "var(--k-surface)",
          border: `1px solid ${selected ? "var(--k-border-strong)" : "var(--k-border)"}`,
          borderLeft: `2px solid ${selected ? stateVar(incident.status) : "transparent"}`,
          borderRadius: "var(--k-radius-md)",
          marginBottom: "var(--k-space-2)",
          transition: "background var(--k-dur-fast) var(--k-ease)",
        }}
      >
        <LoopRing
          reached={reached}
          failed={failed}
          inFlight={inFlight}
          size={20}
        />
        <span
          style={{
            minWidth: 0,
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "var(--k-space-2) var(--k-space-3)",
          }}
        >
          <span style={{ flex: "1 1 180px", minWidth: 0 }}>
            <span style={{ display: "block", fontWeight: 500, overflowWrap: "anywhere" }}>
              {incident.fault_class
                ? `${incident.fault_class} ${faultName(incident.fault_class, incident.fault_name)}`
                : "No fault class"}
            </span>
            <span
              className="k-mono-sm k-faint"
              style={{ display: "block", overflowWrap: "anywhere" }}
            >
              {appName} · {incident.incident_id}
              {incident.service ? ` · ${incident.service}` : ""}
              {incident.diagnosed_by ? ` · ${incident.diagnosed_by}` : ""}
            </span>
          </span>
          <span
            style={{
              display: "inline-flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: "var(--k-space-2)",
            }}
          >
            <StatePill status={incident.status} />
            <span className="k-xs k-muted" style={{ whiteSpace: "nowrap" }}>
              {selected ? "Inspecting" : "Inspect"}
            </span>
            <span className="k-mono-sm k-faint" style={{ whiteSpace: "nowrap" }}>
              {duration(incident.detected_at, incident.resolved_at)}
            </span>
          </span>
        </span>
      </button>
    </li>
  );
}

export function IncidentStream({
  incidents,
  selectedId,
  onSelect,
  events,
  loading = false,
  loaded = true,
  error = "",
  lastReceivedAt = "",
  onRetry,
  maxVisible = 8,
  appFilter = ALL_APPS,
  loadedTotal,
  onShowAllApps,
}: {
  incidents: IncidentSummary[];
  selectedId: string;
  onSelect: (id: string) => void;
  events: LoopEvent[];
  /** True until the first list arrives. An empty list before then is not
   *  "no incidents", and drawing that empty state flashed on every load. */
  loading?: boolean;
  /** False until at least one list response succeeds. */
  loaded?: boolean;
  error?: string;
  lastReceivedAt?: string;
  onRetry?: () => void;
  /** Maximum rows rendered on the dashboard AFTER filtering & active priority. */
  maxVisible?: number;
  appFilter?: string;
  /** Unfiltered recent window count returned by `/v1/incidents` before filtering. */
  loadedTotal?: number;
  onShowAllApps?: () => void;
}) {
  const { active, past } = partitionIncidents(incidents);
  const shownActive = active.slice(0, maxVisible);
  const remaining = Math.max(0, maxVisible - shownActive.length);
  const shownPast = past.slice(0, remaining);
  const shownCount = shownActive.length + shownPast.length;
  const awaitingCount = active.filter(
    (i) => i.status === "AWAITING_APPROVAL",
  ).length;
  const appLabel = projectLabelFor(appFilter);
  const filteredEmpty =
    loaded && incidents.length === 0 && appFilter !== ALL_APPS;
  const firstLoadFailed = !loaded && Boolean(error);
  const stale = loaded && Boolean(error);

  return (
    <section aria-labelledby="stream-heading" aria-busy={loading && !error}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: "var(--k-space-2)",
          marginBottom: "var(--k-space-3)",
        }}
      >
        <h2 id="stream-heading">Incidents</h2>
        {loaded && loadedTotal !== undefined && loadedTotal > 0 && (
          <p className="k-xs k-faint" style={{ margin: 0 }}>
            Showing {shownCount} of {incidents.length} in {appLabel}
            {loadedTotal > incidents.length
              ? ` (from ${loadedTotal} newest loaded${loadedTotal >= RECENT_INCIDENTS_WINDOW ? `, API window ${RECENT_INCIDENTS_WINDOW}` : ""})`
              : loadedTotal >= RECENT_INCIDENTS_WINDOW
                ? ` (API recent window limit: ${RECENT_INCIDENTS_WINDOW})`
                : ""}
          </p>
        )}
      </div>

      {stale && (
        <div
          role="alert"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "var(--k-space-2)",
            marginBottom: "var(--k-space-3)",
            padding: "var(--k-space-2) var(--k-space-3)",
            borderRadius: "var(--k-radius-sm)",
            border: "1px solid var(--k-risk-med)",
            background: "var(--k-risk-med-bg)",
          }}
        >
          <p className="k-xs" style={{ margin: 0, color: "var(--k-risk-med)" }}>
            Retained incident list · captured {formatSnapshotAge(lastReceivedAt)} · Scope: {appLabel} ({incidents.length} loaded). {error}
          </p>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="k-xs"
              style={{
                minHeight: 32,
                padding: "0 10px",
                borderRadius: "var(--k-radius-sm)",
                border: "1px solid var(--k-risk-med)",
                background: "var(--k-surface)",
                color: "var(--k-text)",
              }}
            >
              Retry now
            </button>
          )}
        </div>
      )}

      {firstLoadFailed ? (
        <div
          role="alert"
          style={{
            padding: "var(--k-space-3)",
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
            {error} Retrying automatically.
          </p>
          {onRetry && (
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
          )}
        </div>
      ) : loading ? (
        // §8 Loading: a skeleton block the height of one row, never a spinner.
        <div
          data-testid="incidents-skeleton"
          style={{
            height: 64,
            borderRadius: "var(--k-radius-sm)",
            background: "var(--k-surface-raised)",
          }}
        />
      ) : filteredEmpty ? (
        <div
          style={{
            padding: "var(--k-space-3)",
            borderRadius: "var(--k-radius-sm)",
            border: "1px dashed var(--k-border)",
          }}
        >
          <p className="k-sm k-muted" style={{ margin: 0 }}>
            No active or completed incidents for {appLabel} in the{" "}
            {loadedTotal ?? 0} recent loaded runs.
          </p>
          {onShowAllApps && (
            <button
              type="button"
              onClick={onShowAllApps}
              className="k-sm"
              style={{
                marginTop: "var(--k-space-2)",
                minHeight: 40,
                padding: "0 var(--k-space-3)",
                borderRadius: "var(--k-radius-md)",
                border: "1px solid var(--k-border-strong)",
                background: "transparent",
                color: "var(--k-text)",
              }}
            >
              Show All Apps
            </button>
          )}
        </div>
      ) : incidents.length === 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--k-space-2)" }}>
          <h3 className="k-sm" style={{ margin: 0 }}>
            Active incidents (0)
          </h3>
          {/* Decoration only (§7.12 A): the sentence carries the meaning. */}
          <pre
            aria-hidden="true"
            className="k-ascii-art"
            style={{ marginBottom: "var(--k-space-1)" }}
          >
            {ICOSAHEDRON}
          </pre>
          <p className="k-sm k-muted" style={{ margin: 0 }}>
            No incidents. Kavach is watching one project and has run no loop yet.
          </p>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--k-space-3)" }}>
          <div>
            <h3 className="k-sm" style={{ margin: "0 0 var(--k-space-2)" }}>
              Active incidents ({active.length}
              {awaitingCount > 0 ? ` · ${awaitingCount} awaiting approval` : ""})
            </h3>
            {shownActive.length > 0 ? (
              <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
                {shownActive.map((incident) => (
                  <IncidentRow
                    key={incident.incident_id}
                    incident={incident}
                    selected={incident.incident_id === selectedId}
                    events={events}
                    onSelect={onSelect}
                  />
                ))}
              </ul>
            ) : (
              <p className="k-xs k-faint" style={{ margin: 0 }}>
                No active incidents needing attention
                {appFilter !== ALL_APPS ? ` for ${appLabel}` : ""}.
              </p>
            )}
          </div>

          <div>
            <h3 className="k-xs k-muted" style={{ margin: "0 0 var(--k-space-2)" }}>
              Past activity ({past.length})
            </h3>
            {shownPast.length > 0 ? (
              <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
                {shownPast.map((incident) => (
                  <IncidentRow
                    key={incident.incident_id}
                    incident={incident}
                    selected={incident.incident_id === selectedId}
                    events={events}
                    onSelect={onSelect}
                  />
                ))}
              </ul>
            ) : (
              <p className="k-xs k-faint" style={{ margin: 0 }}>
                {active.length >= maxVisible
                  ? "Past activity is omitted while active incidents fill the dashboard view."
                  : "No completed incidents in this view."}
              </p>
            )}
          </div>
        </div>
      )}

      {loaded && (
        <nav
          aria-label="Past activity destinations"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "var(--k-space-3)",
            marginTop: "var(--k-space-2)",
          }}
        >
          <span className="k-sm">
            <Link href="/history">Open the full history</Link>
            <span className="k-faint"> · all stored runs (global)</span>
          </span>
          <span className="k-sm">
            <Link href="/logs">Operational logs (global)</Link>
            <span className="k-faint"> · control-plane &amp; target logs</span>
          </span>
        </nav>
      )}
    </section>
  );
}

export function HistoryTable({
  incidents,
  title = "History",
  linkIds = false,
}: {
  incidents: IncidentSummary[];
  title?: string;
  /** Each ID opens that incident on the operations screen. */
  linkIds?: boolean;
}) {
  if (incidents.length === 0) return null;
  // Bars scale to the longest FINISHED incident; open ones are not drawn (§7.12 B).
  const longest = Math.max(
    0,
    ...incidents.map((i) => seconds(i.detected_at, i.resolved_at) ?? 0),
  );
  return (
    <section aria-labelledby="history-heading" style={{ marginTop: "var(--k-space-5)", minWidth: 0 }}>
      <h2 id="history-heading" style={{ marginBottom: "var(--k-space-3)" }}>
        {title}
      </h2>
      <div className="k-scroll-x" style={{ border: "1px solid var(--k-border)", borderRadius: "var(--k-radius-sm)" }}>
        <table
          className="k-sm"
          style={{ width: "100%", borderCollapse: "collapse", textAlign: "left" }}
        >
          <caption className="k-sr-only">
            Stored incidents, newest first.
          </caption>
          <thead>
            <tr className="k-xs k-faint">
              <th scope="col" style={{ padding: "6px 8px", fontWeight: 500 }}>
                Incident
              </th>
              <th scope="col" style={{ padding: "6px 8px", fontWeight: 500 }}>
                Fault
              </th>
              <th scope="col" style={{ padding: "6px 8px", fontWeight: 500 }}>
                Service
              </th>
              <th scope="col" style={{ padding: "6px 8px", fontWeight: 500 }}>
                Detected
              </th>
              <th scope="col" style={{ padding: "6px 8px", fontWeight: 500 }}>
                Duration
              </th>
              <th scope="col" style={{ padding: "6px 8px", fontWeight: 500 }}>
                Status
              </th>
              <th scope="col" style={{ padding: "6px 8px", fontWeight: 500 }}>
                Outcome
              </th>
            </tr>
          </thead>
          <tbody className="k-mono-sm">
            {incidents.map((incident) => {
              const s = seconds(incident.detected_at, incident.resolved_at);
              return (
                <tr
                  key={incident.incident_id}
                  style={{ borderTop: "1px solid var(--k-border-subtle)" }}
                >
                  <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>
                    {linkIds ? (
                      <Link href={`/?incident=${encodeURIComponent(incident.incident_id)}`}>
                        {incident.incident_id}
                      </Link>
                    ) : (
                      incident.incident_id
                    )}
                  </td>
                  <td style={{ padding: "6px 8px" }}>{incident.fault_class ?? "—"}</td>
                  <td style={{ padding: "6px 8px" }}>{incident.service ?? "—"}</td>
                  <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>
                    {incident.detected_at.slice(11, 19) || "—"}
                  </td>
                  <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>
                    {/* "—", not "open": `resolved_at` is set only on RESOLVED
                        (loop.py), so an empty one also means NO_FAULT, APPROVED
                        or ESCALATED, all finished. The status pill says which. */}
                    {s === null ? (
                      "—"
                    ) : (
                      <>
                        <span aria-hidden="true" className="k-muted">
                          {bar(s, longest)}
                        </span>{" "}
                        {duration(incident.detected_at, incident.resolved_at)}
                      </>
                    )}
                  </td>
                  <td style={{ padding: "6px 8px" }}>
                    <StatePill status={incident.status} />
                  </td>
                  <td
                    className="k-sm k-muted"
                    style={{
                      padding: "6px 8px",
                      fontFamily: "var(--k-font-sans)",
                      minWidth: 200,
                      overflowWrap: "anywhere",
                    }}
                  >
                    {incident.outcome || "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {longest > 0 && (
        <p className="k-xs k-faint" style={{ margin: "var(--k-space-2) 0 0" }}>
          Duration bars scale to the longest finished incident here ({longest}s).
          One cell is {(longest / BAR_CELLS).toFixed(1)}s.
        </p>
      )}
    </section>
  );
}
