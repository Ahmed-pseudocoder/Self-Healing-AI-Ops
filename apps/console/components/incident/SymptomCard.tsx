/**
 * Observed symptom card grounded in `DetectionOut` (`incident.detection`).
 *
 * Keeps the top of the inspector concise while ensuring operators always see
 * what broke (verdict, reasons, and raw detection signals), even when RCA was
 * skipped, failed, or returned no diagnosis, and without showing empty noise on
 * NO_FAULT runs.
 */

import { Icon } from "../ui/Icon";
import type { Detection, Incident } from "@/lib/api";
import { faultName } from "@/lib/faults";

const isRetrievalMetric = (source: string, kind: string): boolean =>
  kind === "metric" && /retrieval|ragapp|similarity|chunk/i.test(source);

export function SymptomCard({
  incident,
  detection,
}: {
  incident: Incident | null;
  detection: Detection | null;
}) {
  if (!incident) return null;

  if (!detection) {
    return (
      <section aria-labelledby="symptom-heading" className="k-card">
        <p className="k-xs k-faint" style={{ margin: "0 0 2px" }}>
          Observed symptom
        </p>
        <h3 id="symptom-heading">Detection pending</h3>
        <p className="k-sm k-muted" style={{ margin: "6px 0 0" }}>
          No detection verdict recorded for {incident.incident_id} yet.
        </p>
      </section>
    );
  }

  const noFault = incident.status === "NO_FAULT" || detection.verdict === "NO_FAULT";
  const faultLabel = detection.fault_class
    ? `${detection.fault_class} ${faultName(detection.fault_class, detection.fault_name)}`
    : detection.verdict;
  const expandSignalsByDefault = !incident.rca;

  return (
    <section
      aria-labelledby="symptom-heading"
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
          Observed symptom
        </p>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "baseline",
            justifyContent: "space-between",
            gap: "var(--k-space-2)",
          }}
        >
          <h3 id="symptom-heading" style={{ overflowWrap: "anywhere" }}>
            {faultLabel}
          </h3>
          <span className="k-mono-sm k-faint">{detection.verdict}</span>
        </div>
        {(detection.service || detection.concluded_at) && (
          <p className="k-xs k-muted" style={{ margin: "2px 0 0" }}>
            {detection.service ? `on ${detection.service}` : ""}
            {detection.service && detection.concluded_at ? " · " : ""}
            {detection.concluded_at
              ? `detected ${detection.concluded_at.slice(11, 19)} UTC`
              : ""}
          </p>
        )}
      </div>

      {detection.reasons.length > 0 ? (
        <ul
          className="k-sm"
          style={{ margin: 0, paddingLeft: 18, color: "var(--k-text)" }}
        >
          {detection.reasons.map((reason) => (
            <li key={reason} style={{ overflowWrap: "anywhere" }}>
              {reason}
            </li>
          ))}
        </ul>
      ) : (
        <p className="k-sm k-muted" style={{ margin: 0 }}>
          {noFault
            ? incident.outcome || "All detection checks stayed within healthy bounds."
            : "No detection reason strings recorded."}
        </p>
      )}

      {detection.evidence.length > 0 && (
        <details open={expandSignalsByDefault}>
          <summary className="k-xs k-muted" style={{ cursor: "pointer", minHeight: 24 }}>
            Detection signals ({detection.evidence.length})
          </summary>
          <ul
            style={{
              listStyle: "none",
              margin: "6px 0 0",
              padding: 0,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            {detection.evidence.map((ev, index) => (
              <li
                key={`${ev.kind}-${ev.source}-${index}`}
                className="k-sunken"
                style={{
                  padding: "6px 8px",
                  minWidth: 0,
                  borderLeft: ev.supports_fault
                    ? "2px solid var(--k-state-detected)"
                    : "2px solid transparent",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    justifyContent: "space-between",
                    gap: "4px 8px",
                  }}
                >
                  <span className="k-mono-sm" style={{ overflowWrap: "anywhere" }}>
                    {ev.source}
                  </span>
                  <span
                    className="k-xs"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      color: ev.supports_fault
                        ? "var(--k-state-detected)"
                        : "var(--k-text-faint)",
                    }}
                  >
                    <Icon name={ev.supports_fault ? "shield-alert" : "check"} />
                    {ev.supports_fault ? "anomalous signal" : "baseline"}
                  </span>
                </div>
                <p
                  className="k-mono-sm k-muted"
                  style={{ margin: "2px 0 0", overflowWrap: "anywhere" }}
                >
                  observed {ev.value}
                  {ev.expected ? ` · expected ${ev.expected}` : ""} · {ev.kind}
                  {isRetrievalMetric(ev.source, ev.kind)
                    ? " (monitored app retrieval metric)"
                    : ""}
                </p>
              </li>
            ))}
          </ul>
        </details>
      )}

      {detection.pre_verification && (
        <details>
          <summary className="k-xs k-muted" style={{ cursor: "pointer", minHeight: 24 }}>
            Pre-repair probe snapshot (
            {detection.pre_verification.cases.filter((c) => c.passed).length}/
            {detection.pre_verification.cases.length} fast cases passed)
          </summary>
          <p className="k-xs k-muted" style={{ margin: "6px 0 0" }}>
            Health: {detection.pre_verification.health_ok ? "ok" : "failing"} · Fast
            quality: {detection.pre_verification.quality_ok ? "ok" : "failing"} (
            {detection.pre_verification.total_s}s / {detection.pre_verification.budget_s}s
            budget)
          </p>
        </details>
      )}

      {noFault && incident.outcome && (
        <p className="k-xs k-muted" style={{ margin: 0, overflowWrap: "anywhere" }}>
          Outcome: {incident.outcome}
        </p>
      )}
    </section>
  );
}
