/**
 * The operations screen — three zones, DESIGN_SYSTEM.md §6.
 *
 *   left 64px rail   navigation, theme, mode indicator (never scrolls away)
 *   left panel       project identity and dependency health
 *   centre           active incident, Loop Ring and the live timeline
 *   right 380px      inspector in fixed loop order: evidence -> diagnosis
 *                    -> plan -> verification
 *
 * The inspector order never changes, because the operator learns the position.
 *
 * Sized for 1280x720: the whole thing is one viewport-height grid with its own
 * scroll regions, so the active incident and the timeline dominate the screen
 * during a live demo and nothing important needs page scrolling.
 */

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";

import { ActionPlan } from "@/components/incident/ActionPlan";
import { DiagnosisCard } from "@/components/incident/DiagnosisCard";
import { EvidenceList } from "@/components/incident/EvidenceList";
import { IncidentStream, reachedStages } from "@/components/incident/IncidentStream";
import { LoopRing } from "@/components/incident/LoopRing";
import { SymptomCard } from "@/components/incident/SymptomCard";
import { Timeline } from "@/components/incident/Timeline";
import { VerificationStrip } from "@/components/incident/VerificationStrip";
import { ApprovalPanel } from "@/components/safety/ApprovalPanel";
import { AutoCheckSwitch } from "@/components/safety/AutoCheckSwitch";
import { RecentLogsPreview } from "@/components/logs/RecentLogsPreview";
import { DecisionFeedback, type DecisionOutcome } from "@/components/safety/DecisionFeedback";
import { ModeSwitch } from "@/components/safety/ModeSwitch";
import { SystemHealth } from "@/components/safety/SystemHealth";
import { DecisionToast, type DecisionToastNotice } from "@/components/ui/DecisionToast";
import { Icon } from "@/components/ui/Icon";
import { Rail } from "@/components/ui/Rail";
import { StatePill, sentence } from "@/components/ui/pills";
import { api } from "@/lib/api";
import {
  ALL_APPS,
  buildAppOptions,
  filterIncidentsByApp,
  partitionIncidents,
  projectKeyFor,
  projectLabelFor,
} from "@/lib/dashboard";
import { faultName } from "@/lib/faults";
import {
  mergeEvents,
  useEvents,
  useIncidents,
  usePolled,
  useSafetyState,
  useStoredEvents,
  useSystem,
} from "@/lib/live";

// The newest few. Everything else is on the History page (ADR 0029): the
// full table used to sit under this list, 3654px down a 210px box.
const STREAM_MAX = 8;
const loadRecentLogs = () => api.GET("/v1/logs", { params: { query: { limit: 10 } } });

type StoredDecisionNotice = {
  outcome: DecisionOutcome;
  inlineToken?: string;
  showWhileAway: boolean;
};

const ONE_LINE: React.CSSProperties = {
  minWidth: 0,
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

export default function OperationsPage() {
  const {
    system,
    error,
    stale,
    lastReceivedAt,
    refresh: refreshSystem,
  } = useSystem();
  const { mode, metrics, setMode, refresh: refreshSafety } = useSafetyState();
  const logsQuery = usePolled(loadRecentLogs, 5_000);
  const { events, connected } = useEvents();
  const [appFilter, setAppFilter] = useState(ALL_APPS);
  const [selectedId, setSelectedId] = useState("");
  const {
    incidents,
    loaded,
    loading: incidentsLoading,
    error: incidentsError,
    lastReceivedAt: incidentsLastAt,
    selected,
    detailError,
    refresh,
  } = useIncidents(selectedId);
  const [openEvidence, setOpenEvidence] = useState("");
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const [runNotice, setRunNotice] = useState<{ project: string; runId: string } | null>(null);
  const [decisionNotices, setDecisionNotices] = useState<StoredDecisionNotice[]>([]);
  const [unavailablePlans, setUnavailablePlans] = useState<Record<string, boolean>>({});
  const terminalOutcomeIdsRef = useRef<Set<string>>(new Set());
  const latestReadRef = useRef<Record<string, number>>({});
  const [activeToast, setActiveToast] = useState<DecisionToastNotice | null>(null);
  const [focusNoticeId, setFocusNoticeId] = useState("");
  const [checkingNoticeId, setCheckingNoticeId] = useState("");
  const dismissToast = useCallback(() => setActiveToast(null), []);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  // Explicit deep-link / follow-up run target bypasses active app filter by
  // widening the view filter to All Apps so the requested incident is shown.
  const explicitTargetRef = useRef("");

  const appOptions = useMemo(
    () => buildAppOptions(incidents, system),
    [incidents, system],
  );
  const filteredIncidents = useMemo(
    () => filterIncidentsByApp(incidents, appFilter),
    [incidents, appFilter],
  );
  const { active: activeIncidents, past: pastIncidents } = useMemo(
    () => partitionIncidents(filteredIncidents),
    [filteredIncidents],
  );
  const orderedFiltered = useMemo(
    () => [...activeIncidents, ...pastIncidents],
    [activeIncidents, pastIncidents],
  );

  useEffect(() => {
    setOpenEvidence("");
    setDecisionNotices((prev) =>
      prev.some((entry) => entry.inlineToken)
        ? prev.map((entry) =>
            entry.inlineToken ? { ...entry, inlineToken: undefined } : entry,
          )
        : prev,
    );
  }, [selectedId]);

  // The History page (and approved-run links) target /?incident=<id>.
  // Keep URL arrival and browser history transitions aligned with selection.
  useEffect(() => {
    const syncFromLocation = (): void => {
      const wanted = new URLSearchParams(window.location.search).get("incident");
      if (wanted) {
        explicitTargetRef.current = wanted;
        setAppFilter(ALL_APPS);
        setSelectedId(wanted);
      } else {
        explicitTargetRef.current = "";
      }
    };
    syncFromLocation();
    window.addEventListener("popstate", syncFromLocation);
    return () => window.removeEventListener("popstate", syncFromLocation);
  }, []);

  // Jump to a run when it STARTS (if in view), and otherwise pick the highest
  // priority incident inside the active filter so out-of-scope runs never hijack.
  // Always honor an explicit deep-link or Back/Forward selection first.
  const followed = useRef("");
  useEffect(() => {
    const running = system?.running_incident_id;
    if (explicitTargetRef.current) {
      if (running) followed.current = running;
      return;
    }
    if (running && running !== followed.current) {
      followed.current = running;
      const matchesFilter =
        appFilter === ALL_APPS ||
        !system?.project ||
        projectKeyFor(system.project) === appFilter;
      if (matchesFilter) {
        setSelectedId(running);
        return;
      }
    }
    if (!selectedId && orderedFiltered.length > 0) {
      setSelectedId(orderedFiltered[0]?.incident_id ?? "");
    }
  }, [
    system?.running_incident_id,
    system?.project,
    appFilter,
    orderedFiltered,
    selectedId,
  ]);

  const changeAppFilter = useCallback(
    (nextFilter: string): void => {
      explicitTargetRef.current = "";
      setAppFilter(nextFilter);
      if (nextFilter === ALL_APPS || (runNotice && projectKeyFor(runNotice.project) === nextFilter)) {
        setRunNotice(null);
      }
      const nextFiltered = filterIncidentsByApp(incidents, nextFilter);
      if (selectedId && nextFiltered.some((i) => i.incident_id === selectedId)) {
        return;
      }
      const { active, past } = partitionIncidents(nextFiltered);
      setSelectedId(active[0]?.incident_id ?? past[0]?.incident_id ?? "");
    },
    [incidents, selectedId, runNotice],
  );

  const openLinkedIncident = useCallback(
    (targetId: string): void => {
      explicitTargetRef.current = targetId;
      setAppFilter(ALL_APPS);
      setSelectedId(targetId);
      refresh();
    },
    [refresh],
  );

  // Refetch the incident when a stage finishes: the socket carries progress
  // lines, the REST detail carries the structured record the cards render.
  const lastSeq = events.at(-1)?.seq ?? 0;
  useEffect(() => {
    if (lastSeq > 0) {
      refresh();
      refreshSystem();
      refreshSafety();
      logsQuery.refresh();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastSeq]);

  // Stored as well as live, so a past incident keeps its timeline and its
  // ring after the API restarts.
  const storedEvents = useStoredEvents(selectedId);
  const scopedEvents = useMemo(
    () =>
      selectedId
        ? mergeEvents(
            storedEvents,
            events.filter((e) => !e.incident_id || e.incident_id === selectedId),
          )
        : [],
    [events, storedEvents, selectedId],
  );

  const ring = useMemo(
    () => reachedStages(scopedEvents, selectedId),
    [scopedEvents, selectedId],
  );

  const run = async (): Promise<void> => {
    setStarting(true);
    setStartError("");
    setRunNotice(null);
    // try/finally: `api.POST` REJECTS when the control plane is down, and the
    // plain `setStarting(false)` after the await never ran - the button read
    // "Running" and stayed disabled until the page was reloaded.
    try {
      const { data, error: err, response } = await api.POST("/v1/loop/run", {
        params: { query: { rca: true } },
      });
      if (err || !data) {
        setStartError(
          response?.status === 409
            ? "A loop run is already in flight. One writer at a time."
            : response?.status === 412
              ? "No baseline capture on disk. Run `make onboard` against a healthy target first."
              : "Could not start a run. Is the control plane up?",
        );
        return;
      }
      const targetProject = system?.project?.trim() ?? "";
      const inScope =
        appFilter === ALL_APPS ||
        !targetProject ||
        projectKeyFor(targetProject) === appFilter;
      followed.current = data.incident_id;
      if (inScope) {
        explicitTargetRef.current = "";
        setSelectedId(data.incident_id);
      } else {
        setRunNotice({ project: targetProject, runId: data.incident_id });
      }
      refresh();
    } catch {
      setStartError("Could not start a run. Is the control plane up?");
    } finally {
      setStarting(false);
    }
  };

  const inspected = useMemo(() => {
    if (!selected || selected.incident_id !== selectedId) return null;
    if (
      appFilter === ALL_APPS ||
      explicitTargetRef.current === selected.incident_id ||
      projectKeyFor(selected.project) === appFilter
    ) {
      return selected;
    }
    return null;
  }, [selected, selectedId, appFilter]);

  const busy = Boolean(system?.loop_running) || starting;
  // "No active incident" only when nothing is in scope/selected. A selected
  // incident with no class says "No fault class".
  const title = inspected?.fault_class
    ? `${inspected.fault_class} ${faultName(inspected.fault_class, inspected.fault_name)}`
    : inspected
      ? "No fault class"
      : "No active incident";
  const meta = inspected
    ? [
        projectLabelFor(projectKeyFor(inspected.project)),
        inspected.incident_id,
        inspected.service,
        inspected.detected_at && `detected ${inspected.detected_at.slice(11, 19)}`,
        inspected.diagnosed_by,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const evidence = inspected?.rca?.evidence ?? [];
  const cited = inspected?.rca?.diagnosis?.evidence_ids ?? [];
  const quietNoFault =
    inspected?.status === "NO_FAULT" &&
    !inspected.rca &&
    !inspected.decision &&
    !inspected.action &&
    !inspected.planned_action &&
    !inspected.verification &&
    !inspected.unwind;

  const isTerminalOutcome = (kind: DecisionOutcome["kind"]): boolean =>
    kind === "approved" || kind === "rejected" || kind === "reconciled";

  const recordOutcome = (
    outcome: DecisionOutcome,
    inlineToken?: string,
    preserveAwayVisibility = false,
    fromStatusCheck = false,
  ): void => {
    const isTerminal = isTerminalOutcome(outcome.kind);
    const alreadyTerminal = terminalOutcomeIdsRef.current.has(outcome.incidentId);
    if (alreadyTerminal && (!isTerminal || fromStatusCheck)) {
      return;
    }
    // A status reply from a read older than one already applied is stale:
    // without this a slow dashboard check re-locked a panel a newer check
    // had just confirmed (CodeRabbit, PR #4). Terminal outcomes are final and
    // carry no read time.
    if ("readStartedAt" in outcome && outcome.readStartedAt !== undefined) {
      const latest = latestReadRef.current[outcome.incidentId] ?? -Infinity;
      if (outcome.readStartedAt < latest) return;
      latestReadRef.current[outcome.incidentId] = outcome.readStartedAt;
    }
    if (isTerminal) {
      terminalOutcomeIdsRef.current.add(outcome.incidentId);
    }
    const shownInlineOnActivePanel =
      !isTerminal &&
      Boolean(inlineToken) &&
      outcome.incidentId === selectedIdRef.current;
    if (isTerminal && !fromStatusCheck && outcome.incidentId === selectedIdRef.current) {
      setFocusNoticeId(outcome.incidentId);
    }
    if (outcome.kind === "uncertain" && outcome.awaitingStill === false) {
      setUnavailablePlans((prev) =>
        prev[outcome.incidentId] ? prev : { ...prev, [outcome.incidentId]: true },
      );
    } else if (
      isTerminal ||
      ((outcome.kind === "uncertain" || outcome.kind === "conflict") &&
        outcome.awaitingStill === true)
    ) {
      setUnavailablePlans((prev) => {
        if (!prev[outcome.incidentId]) return prev;
        const next = { ...prev };
        delete next[outcome.incidentId];
        return next;
      });
    }
    if (outcome.kind === "approved") {
      setActiveToast({
        id: `${outcome.incidentId}-${outcome.runId}`,
        incidentId: outcome.incidentId,
        kind: "approved",
        runId: outcome.runId,
      });
    } else if (outcome.kind === "rejected") {
      setActiveToast({
        id: `${outcome.incidentId}-rejected`,
        incidentId: outcome.incidentId,
        kind: "rejected",
      });
    }
    setDecisionNotices((prev) => {
      const existing = prev.find((item) => item.outcome.incidentId === outcome.incidentId);
      // Do not allow a delayed/stale status-check result to overwrite or
      // downgrade an already confirmed terminal decision for the same incident.
      if (
        existing &&
        isTerminalOutcome(existing.outcome.kind) &&
        (!isTerminal || fromStatusCheck)
      ) {
        return prev;
      }
      const showWhileAway =
        isTerminal ||
        !shownInlineOnActivePanel ||
        (preserveAwayVisibility && Boolean(existing?.showWhileAway));
      const nextEntry: StoredDecisionNotice = {
        outcome,
        inlineToken: shownInlineOnActivePanel ? inlineToken : undefined,
        showWhileAway,
      };
      return [
        nextEntry,
        ...prev.filter((item) => item.outcome.incidentId !== outcome.incidentId),
      ];
    });
  };

  const checkOutcomeStatus = async (incidentId: string): Promise<void> => {
    if (checkingNoticeId) return;
    setCheckingNoticeId(incidentId);
    const readStartedAt = performance.now();
    try {
      const { data, error: err } = await api.GET("/v1/incidents/{incident_id}", {
        params: { path: { incident_id: incidentId } },
      });
      if (!err && data) {
        if (data.status !== "AWAITING_APPROVAL") {
          const match =
            data.status === "APPROVED"
              ? /fix runs as ([^\s;,.]+)/i.exec(data.outcome)
              : null;
          recordOutcome(
            {
              incidentId,
              kind: "reconciled",
              status: sentence(data.status),
              detail:
                data.outcome || data.escalation_reason || "No further detail recorded.",
              runId: match?.[1],
            },
            undefined,
            false,
            true,
          );
          refresh();
          refreshSystem();
          refreshSafety();
        } else if (!data.awaiting_approval) {
          recordOutcome(
            {
              incidentId,
              kind: "uncertain",
              attempted: "approve",
              detail: `${incidentId} is still recorded as awaiting approval, but its parked executable plan is unavailable. Use control-plane recovery without replaying the write; you can re-check status read-only.`,
              awaitingStill: false,
              readStartedAt,
            },
            undefined,
            true,
            true,
          );
        } else {
          recordOutcome(
            {
              incidentId,
              kind: "uncertain",
              attempted: "approve",
              detail: `Read-only check confirms ${incidentId} is still awaiting approval.`,
              awaitingStill: true,
              readStartedAt,
            },
            undefined,
            true,
            true,
          );
        }
        return;
      }
    } catch {
      // Keep an unreachable status explicit without retrying any write.
    } finally {
      setCheckingNoticeId("");
    }
    recordOutcome(
      {
        incidentId,
        kind: "uncertain",
        attempted: "approve",
        detail: `Cannot reach the Kavach control plane to confirm ${incidentId}'s status. Check again before retrying.`,
        awaitingStill: null,
        readStartedAt,
      },
      undefined,
      true,
      true,
    );
  };

  const visibleNotices = decisionNotices
    .filter((entry) => {
      const { outcome } = entry;
      const isTerminal =
        outcome.kind === "approved" ||
        outcome.kind === "rejected" ||
        outcome.kind === "reconciled";
      if (isTerminal) return true;
      if (outcome.incidentId === inspected?.incident_id) {
        // Hide only while the same mounted ApprovalPanel instance displays it inline.
        return !(inspected.awaiting_approval && entry.inlineToken);
      }
      return entry.showWhileAway;
    })
    .map((entry) => entry.outcome);
  const viewingOtherApp =
    appFilter !== ALL_APPS &&
    Boolean(system?.project) &&
    projectKeyFor(system?.project) !== appFilter;

  return (
    <div style={{ display: "flex", height: "100vh", overflow: "hidden" }}>
      <Rail
        mode={system?.mode ?? "SIMULATION"}
        modeEnforced={system?.mode_is_enforced ?? false}
        current="/"
      />

      <div className="k-zones">
        {/* left: where */}
        <aside
          className="k-scroll"
          aria-label="System health"
          style={{ minWidth: 0 }}
        >
          <SystemHealth
            system={system}
            error={error}
            stale={stale}
            lastReceivedAt={lastReceivedAt}
            incidents={incidents}
            metrics={metrics}
            viewedAppLabel={projectLabelFor(appFilter)}
            onRetry={refreshSystem}
          />
          {system && !system.mode_is_enforced && (
            <div
              role="alert"
              className="k-card"
              style={{
                marginTop: "var(--k-space-4)",
                borderColor: "var(--k-risk-med)",
                background: "var(--k-risk-med-bg)",
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              <p
                className="k-sm"
                style={{
                  margin: 0,
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  fontWeight: 600,
                  color: "var(--k-risk-med)",
                }}
              >
                <Icon name="shield-alert" />
                Safety policy warning · {system.project}
              </p>
              <p className="k-xs" style={{ margin: 0, color: "var(--k-text)" }}>
                Target safety policy could not be read, so mode {system.mode} is
                a fallback and all repairs are refused.
              </p>
            </div>
          )}
          <div style={{ marginTop: "var(--k-space-4)" }}>
            <ModeSwitch
              state={mode}
              targetProject={system?.project}
              onChanged={(next) => {
                setMode(next);
                refreshSystem();
              }}
            />
          </div>
          <div style={{ marginTop: "var(--k-space-4)" }}>
            <AutoCheckSwitch
              mode={system?.mode ?? "SIMULATION"}
              targetProject={system?.project}
            />
          </div>
        </aside>

        {/* centre: what */}
        <main
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--k-space-3)",
            minWidth: 0,
            minHeight: 0,
          }}
        >
          <header
            className="k-panel"
            style={{
              padding: "var(--k-space-3) var(--k-space-4)",
              display: "flex",
              flexWrap: "wrap",
              gap: "var(--k-space-3)",
              alignItems: "center",
              // The 2px gradient top border is permitted only on the active
              // incident panel (§2.4).
              borderTop: busy ? "2px solid transparent" : undefined,
              backgroundImage: busy
                ? "linear-gradient(var(--k-surface), var(--k-surface)), var(--k-loop-gradient)"
                : undefined,
              backgroundOrigin: busy ? "border-box" : undefined,
              backgroundClip: busy ? "padding-box, border-box" : undefined,
            }}
          >
            <LoopRing
              reached={ring.reached}
              failed={ring.failed}
              inFlight={ring.inFlight && busy}
              size={60}
            />
            {/* One line each, so the header stays one ring tall at 1280x720.
                It wrapped to 156px, a fifth of the projector's height. The
                pill sits on the meta line to give the title the width. */}
            <div style={{ flex: 1, minWidth: "min(180px, 100%)" }}>
              <h1 title={title} style={ONE_LINE}>
                {inspected?.fault_class ? (
                  <>
                    <span className="k-mono">{inspected.fault_class}</span>{" "}
                    {faultName(inspected.fault_class, inspected.fault_name)}
                  </>
                ) : (
                  title
                )}
              </h1>
              {inspected ? (
                <div
                  style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}
                >
                  <StatePill status={inspected.status} />
                  <p className="k-mono-sm k-faint" title={meta} style={{ ...ONE_LINE, margin: 0 }}>
                    {meta}
                  </p>
                </div>
              ) : (
                <p className="k-mono-sm k-faint" style={{ margin: "4px 0 0" }}>
                  {appFilter !== ALL_APPS && filteredIncidents.length === 0
                    ? `No incidents for ${projectLabelFor(appFilter)} in this view`
                    : "Inject F06, then start a run to watch the loop"}
                </p>
              )}
            </div>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: "var(--k-space-2)",
              }}
            >
              <label htmlFor="app-filter" className="k-sr-only">
                Filter incidents by app
              </label>
              <select
                id="app-filter"
                aria-label="Filter incidents by app"
                value={appFilter}
                onChange={(e) => changeAppFilter(e.target.value)}
                style={{
                  maxWidth: "100%",
                  minHeight: 40,
                  padding: "0 var(--k-space-3)",
                  borderRadius: "var(--k-radius-md)",
                  border: "1px solid var(--k-border-strong)",
                  background: "var(--k-surface-raised)",
                  color: "var(--k-text)",
                  font: "inherit",
                  fontSize: 13,
                }}
              >
                {appOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => void run()}
                disabled={busy}
                title={
                  busy
                    ? "A loop run is already in flight. One writer at a time."
                    : system?.project
                      ? `Run one pass against configured target ${system.project}`
                      : "Run one pass of detect, diagnose, validate, repair and verify"
                }
                style={{
                  minHeight: 40,
                  padding: "0 var(--k-space-4)",
                  borderRadius: "var(--k-radius-md)",
                  border: "none",
                  background: "var(--k-loop-gradient)",
                  color: "var(--k-text-inverse)",
                  fontWeight: 600,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <Icon name={busy ? "pending" : "activity"} size={15} />
                {busy ? "Running" : "Run loop"}
              </button>
            </div>
          </header>

          {viewingOtherApp && system && (
            <p
              className="k-sm k-muted"
              style={{
                margin: 0,
                padding: "var(--k-space-2) var(--k-space-3)",
                borderRadius: "var(--k-radius-md)",
                border: "1px solid var(--k-border)",
                background: "var(--k-surface-raised)",
              }}
            >
              Viewing incidents for <strong>{projectLabelFor(appFilter)}</strong>.{" "}
              Run loop, mode, and live health probes still target{" "}
              <strong style={{ color: "var(--k-text)" }}>{system.project}</strong>.
            </p>
          )}

          {runNotice && (
            <div
              role="status"
              aria-live="polite"
              aria-label={`Loop run started for ${runNotice.project}`}
              className="k-sm"
              style={{
                margin: 0,
                padding: "var(--k-space-2) var(--k-space-3)",
                borderRadius: "var(--k-radius-md)",
                border: "1px solid var(--k-border-strong)",
                background: "var(--k-surface-raised)",
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "var(--k-space-2)",
              }}
            >
              <span style={{ overflowWrap: "anywhere" }}>
                Started loop run <span className="k-mono-sm">{runNotice.runId}</span>{" "}
                for configured target <strong>{runNotice.project}</strong> (keeping your{" "}
                {projectLabelFor(appFilter)} view intact).
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--k-space-2)" }}>
                <Link
                  href={`/?incident=${encodeURIComponent(runNotice.runId)}`}
                  onClick={(event) => {
                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    setRunNotice(null);
                    openLinkedIncident(runNotice.runId);
                  }}
                  className="k-sm"
                  style={{ fontWeight: 600 }}
                >
                  Open run {runNotice.runId}
                </Link>
                <button
                  type="button"
                  onClick={() => setRunNotice(null)}
                  className="k-xs"
                  style={{
                    minHeight: 32,
                    padding: "0 10px",
                    borderRadius: "var(--k-radius-sm)",
                    border: "1px solid var(--k-border)",
                    background: "var(--k-surface)",
                    color: "var(--k-text-muted)",
                  }}
                >
                  Dismiss
                </button>
              </span>
            </div>
          )}

          {startError && (
            <p
              role="alert"
              className="k-sm"
              style={{
                margin: 0,
                padding: "var(--k-space-3)",
                borderRadius: "var(--k-radius-md)",
                border: "1px solid var(--k-risk-high)",
                background: "var(--k-risk-high-bg)",
                color: "var(--k-risk-high)",
              }}
            >
              {startError}
            </p>
          )}

          <div
            className="k-panel"
            style={{
              padding: "var(--k-space-3) var(--k-space-4)",
              display: "flex",
              flexDirection: "column",
              minHeight: 120,
              flex: "1 1 130px",
            }}
          >
            <Timeline events={scopedEvents} connected={connected} />
          </div>

          <div className="k-scroll k-stream-box">
            <IncidentStream
              incidents={filteredIncidents}
              selectedId={selectedId}
              onSelect={(id) => {
                explicitTargetRef.current = "";
                setSelectedId(id);
              }}
              events={events}
              loading={incidentsLoading}
              loaded={loaded}
              error={incidentsError}
              lastReceivedAt={incidentsLastAt}
              onRetry={refresh}
              maxVisible={STREAM_MAX}
              appFilter={appFilter}
              loadedTotal={incidents.length}
              onShowAllApps={() => changeAppFilter(ALL_APPS)}
            />
          </div>

          <div className="k-panel k-scroll k-logs-box" style={{ padding: "var(--k-space-3)" }}>
            <RecentLogsPreview
              entries={logsQuery.data}
              loading={logsQuery.loading}
              failed={logsQuery.failed}
              stale={logsQuery.stale}
              lastReceivedAt={logsQuery.lastReceivedAt}
              onRetry={logsQuery.refresh}
              viewingOtherAppLabel={viewingOtherApp ? projectLabelFor(appFilter) : ""}
            />
          </div>
        </main>

        {/* right: why. Order is fixed and never changes. */}
        <aside
          className="k-scroll"
          aria-label="Inspector"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--k-space-4)",
            minWidth: 0,
          }}
        >
          {detailError && !inspected && selectedId && (
            <div
              role="alert"
              className="k-card"
              style={{
                borderColor: "var(--k-risk-high)",
                background: "var(--k-risk-high-bg)",
                display: "flex",
                flexDirection: "column",
                gap: "var(--k-space-2)",
              }}
            >
              <p className="k-sm" style={{ margin: 0, color: "var(--k-risk-high)" }}>
                {detailError}
              </p>
              <div>
                <button
                  type="button"
                  onClick={refresh}
                  className="k-xs"
                  style={{
                    minHeight: 34,
                    padding: "0 10px",
                    borderRadius: "var(--k-radius-sm)",
                    border: "1px solid var(--k-risk-high)",
                    background: "var(--k-surface)",
                    color: "var(--k-text)",
                  }}
                >
                  Retry now
                </button>
              </div>
            </div>
          )}
          {visibleNotices.map((notice) => (
            <DecisionFeedback
              key={notice.incidentId}
              outcome={notice}
              selectedIncidentId={selectedId}
              checking={checkingNoticeId === notice.incidentId}
              focusOnMount={focusNoticeId === notice.incidentId}
              suppressLive={notice.kind === "approved" || notice.kind === "rejected"}
              onOpenIncident={(runId) => openLinkedIncident(runId)}
              onCheckStatus={(id) => void checkOutcomeStatus(id)}
              onDismiss={(id) =>
                setDecisionNotices((prev) =>
                  prev.filter((item) => item.outcome.incidentId !== id),
                )
              }
            />
          ))}
          {inspected?.awaiting_approval && (
            <ApprovalPanel
              key={inspected.incident_id}
              incident={inspected}
              planUnavailable={Boolean(unavailablePlans[inspected.incident_id])}
              onOutcome={recordOutcome}
              onDecided={() => {
                refresh();
                refreshSystem();
                refreshSafety();
              }}
            />
          )}
          <SymptomCard
            incident={inspected}
            detection={inspected?.detection ?? null}
          />
          {!quietNoFault && (
            <>
              <EvidenceList
                key={`evidence-${inspected?.incident_id ?? "none"}`}
                items={evidence}
                citedIds={cited}
                openId={openEvidence}
                onOpenChange={setOpenEvidence}
                hasRca={Boolean(inspected?.rca)}
                detectionEvidenceCount={inspected?.detection?.evidence.length ?? 0}
              />
              <DiagnosisCard
                key={`diagnosis-${inspected?.incident_id ?? "none"}`}
                rca={inspected?.rca ?? null}
                onCitationClick={setOpenEvidence}
                availableEvidenceIds={evidence.map((e) => e.eid)}
                incidentStatus={inspected?.status ?? ""}
                diagnosedBy={inspected?.diagnosed_by ?? ""}
              />
              <ActionPlan
                action={inspected?.action ?? null}
                plannedAction={inspected?.planned_action ?? null}
                unwind={inspected?.unwind ?? null}
                decision={inspected?.decision ?? null}
                status={inspected?.status ?? ""}
                awaitingApproval={Boolean(inspected?.awaiting_approval)}
              />
              <VerificationStrip
                verification={inspected?.verification ?? null}
                incident={inspected}
              />
            </>
          )}
        </aside>
      </div>

      <DecisionToast
        toast={activeToast}
        onOpenIncident={openLinkedIncident}
        onDismiss={dismissToast}
      />
    </div>
  );
}
