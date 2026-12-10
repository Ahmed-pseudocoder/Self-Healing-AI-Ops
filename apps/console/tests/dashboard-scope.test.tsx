/**
 * Phase 3 regression suite: live health honesty, active/past separation,
 * "All Apps" view filtering, filter-before-limit, cross-project deep links,
 * Back/Forward navigation, and delayed-response isolation.
 */

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { GET, PUT, POST } = vi.hoisted(() => ({
  GET: vi.fn(),
  PUT: vi.fn(),
  POST: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { GET, PUT, POST } };
});

import OperationsPage from "@/app/page";
import { SystemHealth } from "@/components/safety/SystemHealth";
import type { Incident, IncidentSummary } from "@/lib/api";
import { deriveTargetHealth } from "@/lib/dashboard";

import * as fx from "./fixtures";
import { lastSocket } from "./setup";

const makeSummary = (
  id: string,
  project: string,
  status: IncidentSummary["status"],
  faultClass = "F06",
): IncidentSummary => ({
  incident_id: id,
  project,
  status,
  detected_at: "2026-10-16T11:00:00+00:00",
  resolved_at:
    status === "RESOLVED" || status === "NO_FAULT" || status === "ESCALATED"
      ? "2026-10-16T11:01:00+00:00"
      : "",
  fault_class: faultClass,
  fault_name: faultClass === "F01" ? "endpoint_outage" : "retrieval_collapse",
  service: "backend",
  diagnosed_by: "llm_rca",
  outcome: `${status.toLowerCase()} outcome`,
  app_id: "default",
  resolution_status: "",
  applied_fix: "",
});

const makeDetail = (
  id: string,
  project: string,
  status: Incident["status"],
  extra: Partial<Incident> = {},
): Incident => ({
  ...fx.resolvedIncident,
  incident_id: id,
  project,
  status,
  awaiting_approval: status === "AWAITING_APPROVAL",
  resolved_at: status === "RESOLVED" ? "2026-10-16T11:01:00+00:00" : "",
  outcome: `${status.toLowerCase()} for ${project}`,
  decision:
    status === "AWAITING_APPROVAL" ? fx.awaitingIncident.decision : fx.resolvedIncident.decision,
  ...extra,
});

beforeEach(() => {
  GET.mockReset().mockResolvedValue({ data: undefined, error: undefined });
  PUT.mockReset().mockResolvedValue({ data: fx.modeState, error: undefined });
  POST.mockReset().mockResolvedValue({ data: {}, error: undefined });
  window.history.replaceState({}, "", "/");
});

describe("live health signals and telemetry freshness", () => {
  it("distinguishes configured target health from control-plane deps and avoids Healthy without signals", () => {
    const healthy = deriveTargetHealth(fx.system, "", false, [
      makeDetail("INC-H", "simple-rag", "HEALING"),
    ]);
    expect(healthy.severity).toBe("Healthy");
    expect(healthy.lifecycleLabel).toBe("Healing");
    expect(healthy.targetDeps.map((d) => d.name)).toEqual([
      "Target application",
      "Target database",
      "Ollama, target path",
    ]);

    // Secondary target dependency failing -> Degraded
    const degradedSys = {
      ...fx.system,
      dependencies: fx.system.dependencies.map((d) =>
        d.name === "Target database" ? { ...d, ok: false, detail: "timeout" } : d,
      ),
    };
    expect(deriveTargetHealth(degradedSys, "", false, []).severity).toBe("Degraded");

    // Primary target application down -> Critical
    const criticalSys = {
      ...fx.system,
      dependencies: fx.system.dependencies.map((d) =>
        d.name === "Target application" ? { ...d, ok: false, detail: "503" } : d,
      ),
    };
    expect(deriveTargetHealth(criticalSys, "", false, []).severity).toBe("Critical");

    // Empty dependency list -> Unavailable, never Healthy
    expect(
      deriveTargetHealth({ ...fx.system, dependencies: [] }, "", false, []).severity,
    ).toBe("Unavailable");

    // Render with stale poll + unavailable corpus/metrics + Healing lifecycle
    const unavailableSys = {
      ...fx.system,
      rerank_threshold: null,
      corpus: null,
    };
    render(
      <SystemHealth
        system={unavailableSys}
        error="Cannot reach the Kavach control plane."
        stale
        lastReceivedAt="2026-10-16T11:02:03+00:00"
        metrics={fx.emptyMetrics}
        incidents={[makeDetail("INC-H", "simple-rag", "HEALING")]}
        viewedAppLabel="checkout-rag"
      />,
    );

    expect(screen.getByText("Stale")).toBeInTheDocument();
    expect(screen.getByText("Healing")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/Telemetry stale/);
    expect(screen.getAllByText(/Last received: 11:02:03 UTC/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Live health and controls belong to/)).toHaveTextContent("simple-rag");
    expect(screen.getByText("Target probes · simple-rag")).toBeInTheDocument();
    expect(screen.getByText("Control plane & store")).toBeInTheDocument();
    expect(screen.getAllByText("unavailable").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Global metrics across all stored apps/)).toBeInTheDocument();
  });

  it("keeps target severity Healthy when only safety policy is unreadable, and renders unknown downstream probes honestly", () => {
    // (a) Healthy target probes + unavailable safety policy (`mode_is_enforced: false`)
    const policyUnavailable = {
      ...fx.system,
      mode_is_enforced: false,
      dependencies: fx.system.dependencies.map((d) =>
        d.name === "Safety policy" ? { ...d, ok: false, detail: "unreadable manifest" } : d,
      ),
    };
    const health = deriveTargetHealth(policyUnavailable, "", false, []);
    expect(health.severity).toBe("Healthy");

    const { unmount } = render(
      <SystemHealth system={policyUnavailable} error="" stale={false} />,
    );
    expect(screen.getByText("Healthy")).toBeInTheDocument();
    expect(screen.getByText(/fallback, not this project’s policy/i)).toBeInTheDocument();
    unmount();

    // (b) Unreachable target + explicit "unknown: the target is unreachable" downstream probes
    const unreachableTarget = {
      ...fx.system,
      dependencies: [
        { name: "Kavach control plane", ok: true, detail: "version 0.1.0", endpoint: "self" },
        { name: "Target application", ok: false, detail: "ConnectionRefusedError", endpoint: "http://localhost:8000/healthz" },
        { name: "Target database", ok: false, detail: "unknown: the target is unreachable", endpoint: "postgres (via target)" },
        { name: "Ollama, target path", ok: false, detail: "unknown: the target is unreachable", endpoint: "via Toxiproxy" },
      ],
    };
    expect(deriveTargetHealth(unreachableTarget, "", false, []).severity).toBe("Critical");

    render(<SystemHealth system={unreachableTarget} error="" stale={false} />);
    expect(screen.getByText("Critical")).toBeInTheDocument();
    expect(
      screen.getByText(/Target application failing, Target database unknown, Ollama, target path unknown/),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Target database failing|Ollama, target path failing/),
    ).not.toBeInTheDocument();
    const targetAppRow = screen.getByText("Target application").closest("li")!;
    const targetDbRow = screen.getByText("Target database").closest("li")!;
    const targetLlmRow = screen.getByText("Ollama, target path").closest("li")!;
    expect(within(targetAppRow).getByText("failing")).toBeInTheDocument();
    expect(within(targetDbRow).getByText("unknown")).toBeInTheDocument();
    expect(within(targetDbRow).queryByText("failing")).not.toBeInTheDocument();
    expect(within(targetLlmRow).getByText("unknown")).toBeInTheDocument();
    expect(within(targetLlmRow).queryByText("failing")).not.toBeInTheDocument();

    // (c) Genuinely observed downstream failure stays marked failing alongside unknown peers
    const mixedTarget = {
      ...fx.system,
      dependencies: [
        { name: "Target application", ok: false, detail: "ConnectionRefusedError", endpoint: "http://localhost:8000/healthz" },
        { name: "Target database", ok: false, detail: "timeout connecting to postgres:5432", endpoint: "postgres" },
        { name: "Ollama, target path", ok: false, detail: "unknown: the target is unreachable", endpoint: "via Toxiproxy" },
      ],
    };
    const mixedHealth = deriveTargetHealth(mixedTarget, "", false, []);
    expect(mixedHealth.severity).toBe("Critical");
    expect(mixedHealth.reason).toBe(
      "Target application failing, Target database failing, Ollama, target path unknown",
    );
  });

  it("surfaces a distinct safety-policy warning beside controls when mode_is_enforced is false", async () => {
    GET.mockImplementation((path: string) => {
      if (path === "/v1/system") {
        return Promise.resolve({
          data: { ...fx.system, mode_is_enforced: false },
          error: undefined,
        });
      }
      if (path === "/v1/mode") return Promise.resolve({ data: fx.modeState, error: undefined });
      if (path === "/v1/metrics") return Promise.resolve({ data: fx.metrics, error: undefined });
      if (path === "/v1/auto-check") {
        return Promise.resolve({
          data: { enabled: false, every_s: 300, next_at: null, last_at: null, last_result: "" },
          error: undefined,
        });
      }
      if (path === "/v1/incidents") return Promise.resolve({ data: [], error: undefined });
      return Promise.resolve({ data: undefined, error: undefined });
    });

    render(<OperationsPage />);
    const healthAside = screen.getByRole("complementary", { name: "System health" });
    expect(await within(healthAside).findByText("Healthy")).toBeInTheDocument();
    expect(within(healthAside).getByText(/Safety policy warning · simple-rag/)).toBeInTheDocument();
  });
});

describe("dashboard hierarchy, All Apps filter, and cross-project selection", () => {
  it("filters before applying the stream limit, isolates apps, and clears out-of-scope approval controls", async () => {
    const user = userEvent.setup();
    const list: IncidentSummary[] = [
      makeSummary("INC-A-WAIT", "simple-rag", "AWAITING_APPROVAL", "F06"),
      makeSummary("INC-A-HEAL", "simple-rag", "HEALING", "F01"),
      ...Array.from({ length: 8 }, (_, i) =>
        makeSummary(`INC-A-PAST-${i}`, "simple-rag", "RESOLVED", "F06"),
      ),
      // Pushed beyond the unfiltered 8-row limit, yet inside the API recent window
      makeSummary("INC-B-PAST-1", "checkout-rag", "RESOLVED", "F01"),
      makeSummary("INC-B-PAST-2", "checkout-rag", "ESCALATED", "F07"),
      makeSummary("INC-UNASSIGNED", "", "RESOLVED", "F08"),
    ];
    const details: Record<string, Incident> = {
      "INC-A-WAIT": makeDetail("INC-A-WAIT", "simple-rag", "AWAITING_APPROVAL"),
      "INC-A-HEAL": makeDetail("INC-A-HEAL", "simple-rag", "HEALING"),
      "INC-B-PAST-1": makeDetail("INC-B-PAST-1", "checkout-rag", "RESOLVED", { fault_class: "F01" }),
      "INC-B-PAST-2": makeDetail("INC-B-PAST-2", "checkout-rag", "ESCALATED", { fault_class: "F07" }),
      "INC-UNASSIGNED": makeDetail("INC-UNASSIGNED", "", "RESOLVED", { fault_class: "F08" }),
    };

    GET.mockImplementation((path: string, init?: { params?: { path?: { incident_id?: string } } }) => {
      if (path === "/v1/system") return Promise.resolve({ data: fx.system, error: undefined });
      if (path === "/v1/mode") return Promise.resolve({ data: fx.modeState, error: undefined });
      if (path === "/v1/metrics") return Promise.resolve({ data: fx.metrics, error: undefined });
      if (path === "/v1/auto-check") {
        return Promise.resolve({
          data: { enabled: false, every_s: 300, next_at: null, last_at: null, last_result: "" },
          error: undefined,
        });
      }
      if (path === "/v1/incidents") return Promise.resolve({ data: list, error: undefined });
      if (path === "/v1/incidents/{incident_id}") {
        const id = init?.params?.path?.incident_id ?? "";
        return Promise.resolve({ data: details[id], error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    const stream = (await screen.findByRole("heading", { name: "Incidents" })).closest("section")!;

    // Active section prioritizes awaiting & healing; Past activity stays separate with distinct links
    expect(within(stream).getByText(/Active incidents \(2 · 1 awaiting approval\)/)).toBeInTheDocument();
    expect(within(stream).getByText(/Past activity \(11\)/)).toBeInTheDocument();
    expect(within(stream).getByRole("link", { name: "Open the full history" })).toHaveAttribute("href", "/history");
    expect(within(stream).getByRole("link", { name: "Operational logs (global)" })).toHaveAttribute("href", "/logs");

    // Approval panel is mounted for active incident INC-A-WAIT
    await within(inspector).findByRole("heading", { name: "Approval required" });

    // Real app options built from API projects + honest fallback for unassigned row
    const appSelect = screen.getByRole("combobox", { name: "Filter incidents by app" });
    const optLabels = within(appSelect)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(optLabels).toEqual(["All Apps", "checkout-rag", "simple-rag", "Unassigned app"]);

    // Filter to checkout-rag (all its runs were past index 8 globally, and zero are active!)
    await user.selectOptions(appSelect, "checkout-rag");

    // Out-of-scope ApprovalPanel and incident header for simple-rag disappear immediately
    expect(within(inspector).queryByRole("heading", { name: "Approval required" })).not.toBeInTheDocument();
    expect(
      screen.getByText(
        (_text, node) =>
          node?.tagName === "P" &&
          (node.textContent ?? "").includes("Viewing incidents for checkout-rag") &&
          (node.textContent ?? "").includes("Run loop, mode, and live health probes still target simple-rag"),
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/Applies to configured target simple-rag/)).toBeInTheDocument();
    expect(screen.getByText(/Targets simple-rag/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run loop" })).toHaveAttribute(
      "title",
      "Run one pass against configured target simple-rag",
    );

    // Filter-before-limit reveals checkout-rag's 2 rows and explains scope cleanly
    expect(within(stream).getByText(/Showing 2 of 2 in checkout-rag \(from 13 newest loaded\)/)).toBeInTheDocument();
    expect(within(stream).getByText("No active incidents needing attention for checkout-rag.")).toBeInTheDocument();
    expect(within(stream).getByRole("button", { name: /INC-B-PAST-1/ })).toBeInTheDocument();
    expect(within(stream).getByRole("button", { name: /INC-B-PAST-2/ })).toBeInTheDocument();

    // Preserves selected checkout-rag incident across ordinary same-incident polling
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1, name: /F01 Primary LLM endpoint outage/ })).toBeInTheDocument(),
    );
    act(() => {
      lastSocket()?.receive({
        seq: 1,
        at: "2026-10-16T11:02:00+00:00",
        incident_id: "INC-B-PAST-1",
        stage: "resolve",
        status: "ok",
        message: "poll tick",
      });
    });
    expect(appSelect).toHaveValue("checkout-rag");
    expect(screen.getByRole("heading", { level: 1, name: /F01 Primary LLM endpoint outage/ })).toBeInTheDocument();

    // Switch back to simple-rag -> INC-A-WAIT is selected & ApprovalPanel returns; Run loop still targets simple-rag
    await user.selectOptions(appSelect, "simple-rag");
    await within(inspector).findByRole("heading", { name: "Approval required" });

    // Switch to Unassigned app -> shows unassigned row honestly
    await user.selectOptions(appSelect, "__unassigned__");
    expect(within(stream).getByRole("button", { name: /Unassigned app · INC-UNASSIGNED/ })).toBeInTheDocument();
  });

  it("reveals deep-linked or follow-up incidents across filters, preserves Back/Forward, and drops delayed stale responses", async () => {
    const user = userEvent.setup();
    const list: IncidentSummary[] = [
      makeSummary("INC-A-WAIT", "simple-rag", "AWAITING_APPROVAL", "F06"),
      makeSummary("INC-B-ONLY", "checkout-rag", "RESOLVED", "F01"),
    ];
    let resolveDelayedB: ((v: unknown) => void) | null = null;
    const details: Record<string, Incident> = {
      "INC-A-WAIT": makeDetail("INC-A-WAIT", "simple-rag", "AWAITING_APPROVAL"),
      "INC-B-ONLY": makeDetail("INC-B-ONLY", "checkout-rag", "RESOLVED", { fault_class: "F01" }),
      "INC-A-FOLLOWUP": makeDetail("INC-A-FOLLOWUP", "simple-rag", "RUNNING", { fault_class: "F06" }),
    };

    GET.mockImplementation((path: string, init?: { params?: { path?: { incident_id?: string } } }) => {
      if (path === "/v1/system") return Promise.resolve({ data: fx.system, error: undefined });
      if (path === "/v1/mode") return Promise.resolve({ data: fx.modeState, error: undefined });
      if (path === "/v1/metrics") return Promise.resolve({ data: fx.metrics, error: undefined });
      if (path === "/v1/auto-check") {
        return Promise.resolve({
          data: { enabled: false, every_s: 300, next_at: null, last_at: null, last_result: "" },
          error: undefined,
        });
      }
      if (path === "/v1/incidents") return Promise.resolve({ data: list, error: undefined });
      if (path === "/v1/incidents/{incident_id}") {
        const id = init?.params?.path?.incident_id ?? "";
        if (id === "INC-B-ONLY" && resolveDelayedB === null) {
          return new Promise((resolve) => {
            resolveDelayedB = resolve;
          });
        }
        return Promise.resolve({ data: details[id], error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    POST.mockResolvedValueOnce({
      data: {
        incident_id: "INC-A-FOLLOWUP",
        started_at: "2026-10-16T11:03:00+00:00",
        mode: "APPROVAL",
        rca_enabled: true,
        approved_from: "INC-A-WAIT",
      },
      error: undefined,
    });

    render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector).findByRole("heading", { name: "Approval required" });

    // Start approval of INC-A-WAIT cleanly
    const plan = within(inspector).getByLabelText(/Proposed plan/);
    Object.defineProperty(plan, "scrollHeight", { value: 400, configurable: true });
    Object.defineProperty(plan, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(plan, "scrollTop", { value: 200, configurable: true });
    act(() => {
      plan.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(within(inspector).getByRole("button", { name: "Approve repair" }));
    details["INC-A-WAIT"] = makeDetail("INC-A-WAIT", "simple-rag", "APPROVED");
    await user.click(within(inspector).getByRole("button", { name: "Confirm approval" }));

    const followUpLink = await within(inspector).findByRole("link", {
      name: /Open follow-up run INC-A-FOLLOWUP/,
    });

    // Switch filter to checkout-rag -> triggers slow GET for INC-B-ONLY, then switch quickly back to simple-rag
    const appSelect = screen.getByRole("combobox", { name: "Filter incidents by app" });
    await user.selectOptions(appSelect, "checkout-rag");
    await user.selectOptions(appSelect, "simple-rag");

    // Resolve delayed INC-B-ONLY response AFTER leaving checkout-rag -> must NOT reappear under simple-rag
    await act(async () => {
      resolveDelayedB?.({ data: details["INC-B-ONLY"], error: undefined });
    });
    expect(screen.queryByText(/INC-B-ONLY · backend/)).not.toBeInTheDocument();

    // Filter back to checkout-rag (which hides simple-rag runs), then click Phase 2 follow-up link ->
    // predictable rule widens filter back to All Apps and opens INC-A-FOLLOWUP
    await user.selectOptions(appSelect, "checkout-rag");
    await user.click(followUpLink);
    expect(appSelect).toHaveValue("ALL");
    await waitFor(() =>
      expect(screen.getByTitle(/INC-A-FOLLOWUP/)).toBeInTheDocument(),
    );

    // Back/Forward popstate navigation with ?incident=
    window.history.pushState({}, "", "/?incident=INC-B-ONLY");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() =>
      expect(screen.getByTitle(/INC-B-ONLY · backend/)).toBeInTheDocument(),
    );

    window.history.pushState({}, "", "/?incident=INC-A-FOLLOWUP");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() =>
      expect(screen.getByTitle(/INC-A-FOLLOWUP · backend/)).toBeInTheDocument(),
    );
  });

  it("shows Live health, Active incidents, Recent operational logs headings and handles all log preview states with global scope labeling", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    try {
      const list: IncidentSummary[] = [
        makeSummary("INC-A-1", "simple-rag", "AWAITING_APPROVAL", "F06"),
        makeSummary("INC-B-1", "checkout-rag", "RESOLVED", "F01"),
      ];
      let logMode: "pending" | "loaded" | "empty" | "fail" = "pending";
      const sampleLogs = [
        {
          at: "2026-10-16T11:02:15.123+00:00",
          level: "warning",
          event: "approval_requested",
          incident_id: "INC-A-1",
          detail: "rollback_config waiting for operator",
          exception: "",
          logger: "kavach.loop",
        },
        {
          at: "2026-10-16T11:02:10.000+00:00",
          level: "info",
          event: "detect_complete",
          incident_id: "INC-A-1",
          detail: "F06 retrieval_collapse",
          exception: "",
          logger: "kavach.detect",
        },
      ];
      let resolvePendingLogs: (v: unknown) => void = () => {};

      GET.mockImplementation((path: string, init?: { params?: { path?: { incident_id?: string } } }) => {
        if (path === "/v1/system") return Promise.resolve({ data: fx.system, error: undefined });
        if (path === "/v1/mode") return Promise.resolve({ data: fx.modeState, error: undefined });
        if (path === "/v1/metrics") return Promise.resolve({ data: fx.metrics, error: undefined });
        if (path === "/v1/auto-check") {
          return Promise.resolve({
            data: { enabled: false, every_s: 300, next_at: null, last_at: null, last_result: "" },
            error: undefined,
          });
        }
        if (path === "/v1/incidents") return Promise.resolve({ data: list, error: undefined });
        if (path === "/v1/incidents/{incident_id}") {
          const id = init?.params?.path?.incident_id;
          return Promise.resolve({
            data: makeDetail(id ?? "INC-A-1", id === "INC-B-1" ? "checkout-rag" : "simple-rag", id === "INC-B-1" ? "RESOLVED" : "AWAITING_APPROVAL"),
            error: undefined,
          });
        }
        if (path === "/v1/incidents/{incident_id}/events") {
          return Promise.resolve({ data: [], error: undefined });
        }
        if (path === "/v1/logs") {
          if (logMode === "pending") {
            return new Promise((resolve) => {
              resolvePendingLogs = resolve;
            });
          }
          if (logMode === "fail") return Promise.reject(new TypeError("Failed to fetch"));
          if (logMode === "empty") return Promise.resolve({ data: [], error: undefined });
          return Promise.resolve({ data: sampleLogs, error: undefined });
        }
        return Promise.resolve({ data: undefined, error: undefined });
      });

      const view = render(<OperationsPage />);
      expect(await screen.findByRole("heading", { name: "simple-rag" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Live health" })).toBeInTheDocument();
      expect(await screen.findByRole("heading", { name: /Active incidents/ })).toBeInTheDocument();
      const logsSection = screen
        .getByRole("heading", { name: "Recent operational logs" })
        .closest("section")!;
      expect(within(logsSection).getByText("Loading recent operational logs…")).toBeInTheDocument();
      expect(within(logsSection).getByRole("link", { name: "Open all logs" })).toHaveAttribute("href", "/logs");

      // Resolve initial logs -> timestamp, severity, and message render cleanly
      logMode = "loaded";
      await act(async () => {
        resolvePendingLogs({ data: sampleLogs, error: undefined });
      });
      expect(await within(logsSection).findByText("11:02:15.123")).toBeInTheDocument();
      expect(within(logsSection).getByText("warning")).toBeInTheDocument();
      expect(within(logsSection).getByText(/approval_requested/)).toBeInTheDocument();

      // Switch to checkout-rag -> global scope notice explains logs remain global
      await user.selectOptions(screen.getByRole("combobox", { name: "Filter incidents by app" }), "checkout-rag");
      expect(within(logsSection).getByText(/Global scope:/)).toHaveTextContent(
        /not filtered to checkout-rag/,
      );

      // Refresh failure -> retains existing rows with RetainedNotice + Retry now recovers
      logMode = "fail";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
      expect(await within(logsSection).findByText(/Retained reading · captured/)).toBeInTheDocument();
      expect(within(logsSection).getByText("11:02:15.123")).toBeInTheDocument();

      // Empty log buffer recovers cleanly via Retry now
      logMode = "empty";
      await user.click(within(logsSection).getByRole("button", { name: "Retry now" }));
      expect(
        await within(logsSection).findByText(/No operational logs recorded in the current global control-plane buffer/),
      ).toBeInTheDocument();
      view.unmount();

      // Initial first-load failure shows error alert + working Retry now
      logMode = "fail";
      render(<OperationsPage />);
      const logsSection2 = screen
        .getByRole("heading", { name: "Recent operational logs" })
        .closest("section")!;
      expect(
        await within(logsSection2).findByText(/Operational logs unavailable while the control plane is unreachable/),
      ).toBeInTheDocument();
      logMode = "loaded";
      await user.click(within(logsSection2).getByRole("button", { name: "Retry now" }));
      expect(await within(logsSection2).findByText(/approval_requested/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves explicit deep-link and Back/Forward incident selection when a system poll reports another running incident", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const incA = makeDetail("INC-DEEP-A", "simple-rag", "RESOLVED", { fault_class: "F06" });
      const incB = makeDetail("INC-RUN-B", "simple-rag", "RUNNING", { fault_class: "F01" });
      const incC = makeDetail("INC-RUN-C", "simple-rag", "RUNNING", { fault_class: "F07" });
      const incD = makeDetail("INC-RUN-D", "simple-rag", "RUNNING", { fault_class: "F02" });
      const rows = [
        makeSummary("INC-DEEP-A", "simple-rag", "RESOLVED", "F06"),
        makeSummary("INC-RUN-B", "simple-rag", "RUNNING", "F01"),
        makeSummary("INC-RUN-C", "simple-rag", "RUNNING", "F07"),
        makeSummary("INC-RUN-D", "simple-rag", "RUNNING", "F02"),
      ];
      let sysRunningId = "";

      GET.mockImplementation((path: string, init?: { params?: { path?: { incident_id?: string } } }) => {
        if (path === "/v1/system") {
          return Promise.resolve({
            data: { ...fx.system, loop_running: Boolean(sysRunningId), running_incident_id: sysRunningId },
            error: undefined,
          });
        }
        if (path === "/v1/mode") return Promise.resolve({ data: fx.modeState, error: undefined });
        if (path === "/v1/metrics") return Promise.resolve({ data: fx.metrics, error: undefined });
        if (path === "/v1/auto-check") {
          return Promise.resolve({
            data: { enabled: false, every_s: 300, next_at: null, last_at: null, last_result: "" },
            error: undefined,
          });
        }
        if (path === "/v1/incidents") return Promise.resolve({ data: rows, error: undefined });
        if (path === "/v1/incidents/{incident_id}") {
          const id = init?.params?.path?.incident_id;
          if (id === "INC-RUN-B") return Promise.resolve({ data: incB, error: undefined });
          if (id === "INC-RUN-C") return Promise.resolve({ data: incC, error: undefined });
          if (id === "INC-RUN-D") return Promise.resolve({ data: incD, error: undefined });
          return Promise.resolve({ data: incA, error: undefined });
        }
        if (path === "/v1/incidents/{incident_id}/events") {
          return Promise.resolve({ data: [], error: undefined });
        }
        return Promise.resolve({ data: undefined, error: undefined });
      });

      // 1. Initial deep-link to INC-DEEP-A, followed by /v1/system poll reporting INC-RUN-B
      window.history.replaceState({}, "", "/?incident=INC-DEEP-A");
      render(<OperationsPage />);
      expect(await screen.findByTitle(/INC-DEEP-A/)).toBeInTheDocument();

      sysRunningId = "INC-RUN-B";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });

      // Explicit deep-link stays intact; INC-RUN-B does not hijack selection
      expect(screen.getByTitle(/INC-DEEP-A/)).toBeInTheDocument();
      expect(screen.queryByTitle(/INC-RUN-B/)).not.toBeInTheDocument();
      expect(window.location.search).toBe("?incident=INC-DEEP-A");

      // 2. Back/Forward popstate to INC-DEEP-A followed by /v1/system reporting INC-RUN-C
      window.history.pushState({}, "", "/?incident=INC-RUN-B");
      act(() => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(await screen.findByTitle(/INC-RUN-B/)).toBeInTheDocument();

      window.history.pushState({}, "", "/?incident=INC-DEEP-A");
      act(() => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(await screen.findByTitle(/INC-DEEP-A/)).toBeInTheDocument();

      sysRunningId = "INC-RUN-C";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
      expect(screen.getByTitle(/INC-DEEP-A/)).toBeInTheDocument();
      expect(screen.queryByTitle(/INC-RUN-C/)).not.toBeInTheDocument();

      // 3. Repro: deep link selects A while poll announces B -> operator selects C manually -> C stays selected (B recorded as observed),
      // while a genuinely new run D still auto-follows.
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      window.history.pushState({}, "", "/?incident=INC-DEEP-A");
      act(() => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(await screen.findByTitle(/INC-DEEP-A/)).toBeInTheDocument();

      sysRunningId = "INC-RUN-B";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
      expect(screen.getByTitle(/INC-DEEP-A/)).toBeInTheDocument();

      const stream = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
      await user.click(within(stream).getByRole("button", { name: /INC-RUN-C/ }));
      expect(await screen.findByTitle(/INC-RUN-C/)).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
      expect(screen.getByTitle(/INC-RUN-C/)).toBeInTheDocument();
      expect(screen.queryByTitle(/INC-RUN-B/)).not.toBeInTheDocument();

      sysRunningId = "INC-RUN-D";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
      expect(await screen.findByTitle(/INC-RUN-D/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps app B filter and inspected incident intact when Run loop starts a run for configured target A across POST and system poll", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    try {
      const list: IncidentSummary[] = [
        makeSummary("INC-A-1", "simple-rag", "RESOLVED", "F06"),
        makeSummary("INC-B-1", "checkout-rag", "RESOLVED", "F01"),
      ];
      const details: Record<string, Incident> = {
        "INC-A-1": makeDetail("INC-A-1", "simple-rag", "RESOLVED", { fault_class: "F06" }),
        "INC-B-1": makeDetail("INC-B-1", "checkout-rag", "RESOLVED", { fault_class: "F01" }),
        "INC-A-NEW": makeDetail("INC-A-NEW", "simple-rag", "RUNNING", { fault_class: "F06" }),
      };
      let runningId = "";

      GET.mockImplementation((path: string, init?: { params?: { path?: { incident_id?: string } } }) => {
        if (path === "/v1/system") {
          return Promise.resolve({
            data: { ...fx.system, project: "simple-rag", loop_running: Boolean(runningId), running_incident_id: runningId },
            error: undefined,
          });
        }
        if (path === "/v1/mode") return Promise.resolve({ data: fx.modeState, error: undefined });
        if (path === "/v1/metrics") return Promise.resolve({ data: fx.metrics, error: undefined });
        if (path === "/v1/auto-check") {
          return Promise.resolve({
            data: { enabled: false, every_s: 300, next_at: null, last_at: null, last_result: "" },
            error: undefined,
          });
        }
        if (path === "/v1/incidents") return Promise.resolve({ data: list, error: undefined });
        if (path === "/v1/incidents/{incident_id}") {
          const id = init?.params?.path?.incident_id ?? "";
          return Promise.resolve({ data: details[id], error: undefined });
        }
        if (path === "/v1/incidents/{incident_id}/events") {
          return Promise.resolve({ data: [], error: undefined });
        }
        return Promise.resolve({ data: undefined, error: undefined });
      });

      POST.mockImplementationOnce(() => {
        runningId = "INC-A-NEW";
        list.unshift(makeSummary("INC-A-NEW", "simple-rag", "RUNNING", "F06"));
        return Promise.resolve({
          data: {
            incident_id: "INC-A-NEW",
            started_at: "2026-10-16T11:10:00+00:00",
            mode: "APPROVAL",
            rca_enabled: true,
            approved_from: "",
          },
          error: undefined,
        });
      });

      render(<OperationsPage />);
      expect(await screen.findByTitle(/INC-A-1 · backend/, {}, { timeout: 4000 })).toBeInTheDocument();
      const appSelect = screen.getByRole("combobox", { name: "Filter incidents by app" });
      await user.selectOptions(appSelect, "checkout-rag");
      expect(await screen.findByTitle(/INC-B-1 · backend/, {}, { timeout: 4000 })).toBeInTheDocument();

      // Start Run loop for configured target simple-rag while viewing checkout-rag
      await user.click(screen.getByRole("button", { name: "Run loop" }));

      // Acknowledgment identifies configured target simple-rag and INC-A-NEW while keeping checkout-rag + INC-B-1
      const ack = await screen.findByRole("status", { name: /Loop run started/ });
      expect(ack).toHaveTextContent(/simple-rag/);
      expect(ack).toHaveTextContent(/INC-A-NEW/);
      expect(appSelect).toHaveValue("checkout-rag");
      expect(screen.getByRole("heading", { level: 1, name: /F01 Primary LLM endpoint outage/ })).toBeInTheDocument();
      expect(screen.getByTitle(/INC-B-1 · backend/)).toBeInTheDocument();

      // Subsequent /v1/system poll reporting running_incident_id: "INC-A-NEW" also keeps checkout-rag + INC-B-1 intact
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
      expect(appSelect).toHaveValue("checkout-rag");
      expect(screen.getByTitle(/INC-B-1 · backend/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
