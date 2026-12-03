/**
 * The left zone: live configured-target health, telemetry freshness, and
 * control-plane dependencies.
 *
 * Two Ollama rows, not one, and the distinction is the point: the target
 * reaches Ollama through Toxiproxy, Kavach reaches it directly and must keep
 * working when the target's path is broken (PRD.md §6.3).
 *
 * Health severity labels (`Healthy`, `Degraded`, `Critical`, `Stale`,
 * `Unavailable`) are derived strictly from `/v1/system` signals, while incident
 * lifecycle (`Healing`, `Awaiting approval`, `Checking`, `Idle`) is shown
 * separately so target availability is never conflated with loop state.
 */

import { Icon, type IconName } from "../ui/Icon";
import { formatSnapshotAge } from "../ui/Page";
import { OkText, StatePill } from "../ui/pills";
import type { FleetMetrics, Incident, System } from "@/lib/api";
import { deriveTargetHealth, type HealthSeverity } from "@/lib/dashboard";

const SEVERITY_STYLE: Record<
  HealthSeverity,
  { icon: IconName; fg: string; bg: string }
> = {
  Healthy: {
    icon: "check",
    fg: "var(--k-risk-low)",
    bg: "var(--k-risk-low-bg)",
  },
  Degraded: {
    icon: "shield-alert",
    fg: "var(--k-risk-med)",
    bg: "var(--k-risk-med-bg)",
  },
  Critical: {
    icon: "cross",
    fg: "var(--k-risk-high)",
    bg: "var(--k-risk-high-bg)",
  },
  Stale: {
    icon: "clock",
    fg: "var(--k-risk-med)",
    bg: "var(--k-risk-med-bg)",
  },
  Unavailable: {
    icon: "ban",
    fg: "var(--k-risk-denied)",
    bg: "var(--k-risk-denied-bg)",
  },
};

/** A rate the backend reports as null has no data behind it. Rendering it as
 *  0 would claim "instant" where the truth is "never measured", which is the
 *  one number this project must not fabricate. */
function Readout({ label, value }: { label: string; value: string | null }) {
  return (
    <div>
      <div className="k-mono-metric">{value ?? "—"}</div>
      <div className="k-xs k-faint">{label}</div>
    </div>
  );
}

function probeStatus(dependency: System["dependencies"][number]): {
  kind: "ok" | "unknown" | "failing";
} {
  if (dependency.ok) return { kind: "ok" };
  if (/^unknown\b/i.test(dependency.detail.trim())) {
    return { kind: "unknown" };
  }
  return { kind: "failing" };
}

function DependencyList({
  title,
  items,
}: {
  title: string;
  items: System["dependencies"];
}) {
  if (items.length === 0) {
    return (
      <div>
        <h3 style={{ marginBottom: "var(--k-space-2)" }}>{title}</h3>
        <p className="k-xs k-faint" style={{ margin: 0 }}>
          Unavailable — no probes reported.
        </p>
      </div>
    );
  }

  const healthy = items.filter((d) => d.ok).length;
  return (
    <div>
      <h3 style={{ marginBottom: "var(--k-space-2)" }}>
        {title}{" "}
        <span className="k-xs k-faint" style={{ fontWeight: 400 }}>
          {healthy}/{items.length} ok
        </span>
      </h3>
      <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {items.map((dependency) => {
          const status = probeStatus(dependency);
          return (
            <li
              key={dependency.name}
              style={{
                padding: "6px 0",
                borderBottom: "1px solid var(--k-border-subtle)",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "baseline",
                  justifyContent: "space-between",
                  gap: "var(--k-space-2)",
                }}
              >
                <span className="k-sm">{dependency.name}</span>
                <span className="k-xs">
                  {status.kind === "unknown" ? (
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        color: "var(--k-text-muted)",
                      }}
                    >
                      <Icon name="pending" />
                      unknown
                    </span>
                  ) : (
                    <OkText
                      ok={status.kind === "ok"}
                      okWord="ok"
                      badWord="failing"
                    />
                  )}
                </span>
              </div>
              {(dependency.detail || dependency.endpoint) && (
                <p
                  className="k-mono-sm k-faint"
                  style={{ margin: "2px 0 0", overflowWrap: "anywhere" }}
                >
                  {dependency.endpoint}
                  {dependency.detail ? ` · ${dependency.detail}` : ""}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const formatReceivedTime = (iso: string): string =>
  iso ? `${iso.slice(11, 19)} UTC` : "awaiting poll";

export function SystemHealth({
  system,
  error,
  metrics = null,
  incidents = [],
  stale = false,
  lastReceivedAt = "",
  viewedAppLabel,
  onRetry,
}: {
  system: System | null;
  error: string;
  metrics?: FleetMetrics | null;
  incidents?: readonly Pick<Incident, "project" | "status">[];
  stale?: boolean;
  lastReceivedAt?: string;
  viewedAppLabel?: string;
  onRetry?: () => void;
}) {
  if (!system && error) {
    return (
      <section aria-labelledby="health-heading" className="k-card" style={{ minWidth: 0 }}>
        <h2 id="health-heading">System</h2>
        <p className="k-xs k-faint" style={{ margin: "4px 0 0" }}>
          Telemetry unavailable
        </p>
        <p
          role="alert"
          className="k-sm"
          style={{ margin: "8px 0 0", color: "var(--k-risk-high)", overflowWrap: "anywhere" }}
        >
          {error}
        </p>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="k-sm"
            style={{
              marginTop: "var(--k-space-3)",
              minHeight: 40,
              padding: "0 var(--k-space-3)",
              borderRadius: "var(--k-radius-md)",
              border: "1px solid var(--k-border-strong)",
              background: "var(--k-surface-raised)",
              color: "var(--k-text)",
            }}
          >
            Retry connection
          </button>
        )}
      </section>
    );
  }

  if (!system) {
    return (
      <section aria-labelledby="health-heading" className="k-card">
        <h2 id="health-heading">System</h2>
        <div
          aria-hidden="true"
          style={{
            marginTop: 8,
            height: 120,
            borderRadius: "var(--k-radius-sm)",
            background: "var(--k-surface-raised)",
          }}
        />
        <span className="k-sr-only">Loading system health.</span>
      </section>
    );
  }

  const isStale = Boolean(stale || error);
  const summary = deriveTargetHealth(system, error, isStale, incidents);
  const sev = SEVERITY_STYLE[summary.severity];
  const healthy = system.dependencies.filter((d) => d.ok).length;
  const viewingDifferentApp =
    Boolean(viewedAppLabel) &&
    viewedAppLabel !== "All Apps" &&
    viewedAppLabel !== system.project;

  return (
    <section
      aria-labelledby="health-heading"
      style={{ display: "flex", flexDirection: "column", gap: "var(--k-space-4)" }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--k-space-2)" }}>
        <p className="k-xs k-faint" style={{ margin: 0 }}>
          Live health · configured target
        </p>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "var(--k-space-2)",
          }}
        >
          <h2 id="health-heading">{system.project}</h2>
          <span
            className="k-xs"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "2px 10px",
              borderRadius: "var(--k-radius-sm)",
              color: sev.fg,
              background: sev.bg,
              border: `1px solid color-mix(in srgb, ${sev.fg} 30%, transparent)`,
            }}
          >
            <Icon name={sev.icon} />
            {summary.severity}
          </span>
        </div>

        <p className="k-xs k-muted" style={{ margin: 0, overflowWrap: "anywhere" }}>
          {summary.reason}
          {lastReceivedAt ? ` · Last received: ${formatReceivedTime(lastReceivedAt)}` : ""}
        </p>

        {summary.lifecycleLabel !== "Idle" && (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span className="k-xs k-faint">Lifecycle</span>
            {summary.lifecycleLabel === "Healing" ? (
              <StatePill status="HEALING" />
            ) : summary.lifecycleLabel === "Awaiting approval" ? (
              <StatePill status="AWAITING_APPROVAL" />
            ) : (
              <StatePill status="RUNNING" />
            )}
          </div>
        )}

        {viewingDifferentApp && (
          <p
            className="k-xs"
            style={{
              margin: 0,
              padding: "6px 8px",
              borderRadius: "var(--k-radius-sm)",
              border: "1px solid var(--k-border)",
              background: "var(--k-surface-raised)",
              color: "var(--k-text-muted)",
            }}
          >
            Live health and controls belong to <strong style={{ color: "var(--k-text)" }}>{system.project}</strong>{" "}
            while you inspect {viewedAppLabel}.
          </p>
        )}

        {isStale && (
          <div
            role="alert"
            className="k-xs"
            style={{
              padding: "6px 8px",
              borderRadius: "var(--k-radius-sm)",
              border: "1px solid var(--k-risk-med)",
              background: "var(--k-risk-med-bg)",
              color: "var(--k-risk-med)",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <p style={{ margin: 0, overflowWrap: "anywhere" }}>
              Telemetry stale: {error || "could not refresh `/v1/system`."}
              {lastReceivedAt
                ? ` Retained reading captured ${formatSnapshotAge(lastReceivedAt)} · Last received: ${formatReceivedTime(lastReceivedAt)}.`
                : ""}{" "}
              Scope: configured target {system.project} ({system.dependencies.length} probes).
            </p>
            {onRetry && (
              <div>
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
                    fontWeight: 500,
                  }}
                >
                  Retry connection
                </button>
              </div>
            )}
          </div>
        )}

        <dl
          className="k-mono-sm"
          style={{
            margin: "2px 0 0",
            display: "grid",
            gridTemplateColumns: "auto minmax(0, 1fr)",
            gap: "2px var(--k-space-2)",
          }}
        >
          <dt className="k-faint">compose</dt>
          <dd style={{ margin: 0, overflowWrap: "anywhere" }}>
            {system.compose_project}
          </dd>
          <dt className="k-faint">threshold</dt>
          <dd style={{ margin: 0 }}>
            {system.rerank_threshold ?? "unavailable"}
          </dd>
          <dt className="k-faint">config</dt>
          <dd style={{ margin: 0, overflowWrap: "anywhere" }}>
            {system.config_hash || "unavailable"}
          </dd>
          <dt className="k-faint">corpus</dt>
          <dd style={{ margin: 0 }}>
            {system.corpus
              ? `${system.corpus.chunks ?? "?"} chunks / ${system.corpus.files ?? "?"} files`
              : "unavailable"}
          </dd>
          <dt className="k-faint">kavach</dt>
          <dd style={{ margin: 0 }}>{system.kavach_version}</dd>
        </dl>
      </div>

      {metrics && (
        <div>
          <h3 style={{ marginBottom: 2 }}>Fleet</h3>
          <p className="k-xs k-faint" style={{ margin: "0 0 var(--k-space-2)" }}>
            Global metrics across all stored apps
          </p>
          {metrics.available ? (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: "var(--k-space-3)",
              }}
            >
              <Readout
                label="MTTR"
                value={
                  metrics.mttr_seconds === null || metrics.mttr_seconds === undefined
                    ? null
                    : `${metrics.mttr_seconds}s`
                }
              />
              <Readout
                label="Repair success"
                value={
                  metrics.repair_success_rate === null ||
                  metrics.repair_success_rate === undefined
                    ? null
                    : `${Math.round(metrics.repair_success_rate * 100)}%`
                }
              />
              {/* "Healed", not "Auto-healed": the store counts every RESOLVED
                  row, and in APPROVAL mode a person approved each of them. */}
              <Readout label="Healed" value={String(metrics.auto_healed)} />
              <Readout label="Awaiting" value={String(metrics.awaiting)} />
            </div>
          ) : (
            <p className="k-sm k-muted" style={{ margin: 0 }}>
              No incident store, so there is nothing to average. MTTR and repair
              success need persisted history.
            </p>
          )}
        </div>
      )}

      {summary.targetDeps.length > 0 && (
        <DependencyList
          title={`Target probes · ${system.project}`}
          items={summary.targetDeps}
        />
      )}

      <DependencyList
        title={summary.targetDeps.length > 0 ? "Control plane & store" : "Dependencies"}
        items={
          summary.targetDeps.length > 0
            ? summary.platformDeps
            : system.dependencies
        }
      />

      {system.dependencies.length > 0 && (
        <p className="k-xs k-faint" style={{ margin: 0 }}>
          {healthy}/{system.dependencies.length} total probes ok
        </p>
      )}

      <p
        className="k-xs"
        style={{
          margin: 0,
          display: "flex",
          gap: 6,
          color: "var(--k-text-faint)",
        }}
      >
        <Icon name="info" />
        <span>
          {system.mode_is_enforced ? (
            <>
              Mode {system.mode} is enforced: every repair passes `permit()`
              before anything is written, and the deny-list is refused in every
              mode.
            </>
          ) : (
            <>
              Mode {system.mode} is a fallback, not this project&rsquo;s policy:
              the target manifest could not be read, so there is nothing to run
              under and every repair is refused. See the Safety policy row.
            </>
          )}
        </span>
      </p>
    </section>
  );
}
