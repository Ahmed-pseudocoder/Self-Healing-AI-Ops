/**
 * Pure dashboard derivation helpers: app filtering, upstream lifecycle
 * partitioning, and signal-backed live health summaries.
 *
 * Backend scope note: `/v1/incidents` defaults to the newest 50 rows and
 * `/v1/system`, `/v1/mode`, `/v1/metrics`, and `/v1/logs` reflect only the single
 * configured target (or global store). Full multi-target fleet health and
 * per-project server-side aggregates require backend per-project endpoints.
 */

import type { Incident, IncidentSummary, System } from "./api";

export const ALL_APPS = "ALL";
export const UNASSIGNED_APP = "__unassigned__";
export const RECENT_INCIDENTS_WINDOW = 50;

const TARGET_DEPENDENCY_NAMES = new Set([
  "Target application",
  "Target database",
  "Ollama, target path",
]);

// Upstream `IncidentStatus` terminal vs in-progress lifecycle (loop.py):
// NO_FAULT, RESOLVED, ESCALATED, and APPROVED are terminal; all remaining
// statuses represent active work or operator-gated waiting plans.
const ACTIVE_PRIORITY: Record<string, number> = {
  AWAITING_APPROVAL: 0,
  HEALING: 1,
  DETECTED: 2,
  RUNNING: 3,
};

export type AppFilterOption = {
  value: string;
  label: string;
};

export type HealthSeverity =
  | "Healthy"
  | "Degraded"
  | "Critical"
  | "Stale"
  | "Unavailable";

export type TargetHealthSummary = {
  severity: HealthSeverity;
  reason: string;
  targetDeps: System["dependencies"];
  platformDeps: System["dependencies"];
  lifecycleLabel: "Healing" | "Awaiting approval" | "Checking" | "Idle";
};

export const projectKeyFor = (project?: string | null): string => {
  const trimmed = project?.trim() ?? "";
  return trimmed || UNASSIGNED_APP;
};

export const projectLabelFor = (key: string): string =>
  key === ALL_APPS
    ? "All Apps"
    : key === UNASSIGNED_APP
      ? "Unassigned app"
      : key;

export const isActiveStatus = (status: string): boolean =>
  Object.prototype.hasOwnProperty.call(ACTIVE_PRIORITY, status);

export function filterIncidentsByApp<T extends Pick<IncidentSummary, "project">>(
  incidents: readonly T[],
  appFilter: string,
): T[] {
  if (appFilter === ALL_APPS) return [...incidents];
  return incidents.filter((inc) => projectKeyFor(inc.project) === appFilter);
}

export function partitionIncidents<
  T extends Pick<IncidentSummary, "status" | "detected_at">,
>(incidents: readonly T[]): { active: T[]; past: T[] } {
  const active: T[] = [];
  const past: T[] = [];
  for (const incident of incidents) {
    if (isActiveStatus(incident.status)) {
      active.push(incident);
    } else {
      past.push(incident);
    }
  }
  // Prioritize incidents needing operator approval first, then active healing
  // and detection, preserving the API's newest-first order within each tier.
  active.sort((a, b) => {
    const pa = ACTIVE_PRIORITY[a.status] ?? 99;
    const pb = ACTIVE_PRIORITY[b.status] ?? 99;
    return pa - pb;
  });
  return { active, past };
}

export function buildAppOptions(
  incidents: readonly Pick<IncidentSummary, "project">[],
  system: System | null,
): AppFilterOption[] {
  const realProjects = new Set<string>();
  let hasUnassigned = false;

  if (system?.project?.trim()) {
    realProjects.add(system.project.trim());
  }
  for (const inc of incidents) {
    const key = projectKeyFor(inc.project);
    if (key === UNASSIGNED_APP) {
      hasUnassigned = true;
    } else {
      realProjects.add(key);
    }
  }

  const sorted = [...realProjects].sort((a, b) => a.localeCompare(b));
  const options: AppFilterOption[] = [{ value: ALL_APPS, label: "All Apps" }];
  for (const project of sorted) {
    options.push({ value: project, label: project });
  }
  if (hasUnassigned) {
    options.push({ value: UNASSIGNED_APP, label: "Unassigned app" });
  }
  return options;
}

export type ProbeState = "ok" | "unknown" | "failing";

/** Single source of truth for classifying /v1/system dependency probes. */
export function classifyProbe(
  dependency: Pick<System["dependencies"][number], "ok" | "detail">,
): ProbeState {
  if (dependency.ok) return "ok";
  if (/^unknown\b/i.test(dependency.detail.trim())) {
    return "unknown";
  }
  return "failing";
}

export function deriveTargetHealth(
  system: System | null,
  error: string,
  stale: boolean,
  incidents: readonly Pick<Incident, "project" | "status">[] = [],
): TargetHealthSummary {
  if (!system) {
    return {
      severity: "Unavailable",
      reason: error || "Control plane health has not arrived yet.",
      targetDeps: [],
      platformDeps: [],
      lifecycleLabel: "Idle",
    };
  }

  const deps = system.dependencies ?? [];
  const targetDeps = deps.filter((d) => TARGET_DEPENDENCY_NAMES.has(d.name));
  const platformDeps = deps.filter((d) => !TARGET_DEPENDENCY_NAMES.has(d.name));

  const targetIncidents = incidents.filter(
    (i) => projectKeyFor(i.project) === projectKeyFor(system.project),
  );
  const lifecycleLabel: TargetHealthSummary["lifecycleLabel"] = targetIncidents.some(
    (i) => i.status === "HEALING",
  )
    ? "Healing"
    : targetIncidents.some((i) => i.status === "AWAITING_APPROVAL")
      ? "Awaiting approval"
      : system.loop_running ||
          targetIncidents.some(
            (i) => i.status === "DETECTED" || i.status === "RUNNING",
          )
        ? "Checking"
        : "Idle";

  if (error || stale) {
    return {
      severity: "Stale",
      reason: error || "Latest health refresh did not succeed.",
      targetDeps,
      platformDeps,
      lifecycleLabel,
    };
  }

  if (targetDeps.length === 0) {
    return {
      severity: "Unavailable",
      reason: "No target health probes reported by /v1/system.",
      targetDeps,
      platformDeps,
      lifecycleLabel,
    };
  }

  const appDep = targetDeps.find((d) => d.name === "Target application");
  const failing = targetDeps.filter((d) => classifyProbe(d) === "failing");
  const unknown = targetDeps.filter((d) => classifyProbe(d) === "unknown");
  const formatProbeIssues = (): string =>
    [
      ...failing.map((d) => `${d.name} failing`),
      ...unknown.map((d) => `${d.name} unknown`),
    ].join(", ");

  if (failing.length === 0 && unknown.length === targetDeps.length) {
    return {
      severity: "Unavailable",
      reason: formatProbeIssues(),
      targetDeps,
      platformDeps,
      lifecycleLabel,
    };
  }

  if ((appDep && classifyProbe(appDep) === "failing") || failing.length === targetDeps.length) {
    return {
      severity: "Critical",
      reason: formatProbeIssues(),
      targetDeps,
      platformDeps,
      lifecycleLabel,
    };
  }

  if (failing.length > 0 || unknown.length > 0) {
    return {
      severity: "Degraded",
      reason: formatProbeIssues(),
      targetDeps,
      platformDeps,
      lifecycleLabel,
    };
  }

  return {
    severity: "Healthy",
    reason: `All ${targetDeps.length} target probes ok`,
    targetDeps,
    platformDeps,
    lifecycleLabel,
  };
}
