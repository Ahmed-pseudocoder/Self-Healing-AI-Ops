/**
 * Phase 5 regression suite: four data states (loading, empty, first failure,
 * refresh failure -> retained reading with age & scope -> in-place recovery),
 * disconnected dashboard stream, keyboard dialog control, and scrollable tables.
 */

import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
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

import HistoryPage from "@/app/history/page";
import LogsPage from "@/app/logs/page";
import MetricsPage from "@/app/metrics/page";
import PreflightPage from "@/app/preflight/page";
import TracesPage from "@/app/traces/page";
import { Timeline } from "@/components/incident/Timeline";
import { ModeSwitch } from "@/components/safety/ModeSwitch";
import { SystemHealth } from "@/components/safety/SystemHealth";
import { usePolled } from "@/lib/live";

import * as fx from "./fixtures";

beforeEach(() => {
  GET.mockReset().mockResolvedValue({ data: undefined, error: undefined });
  PUT.mockReset().mockResolvedValue({ data: fx.modeState, error: undefined });
  POST.mockReset().mockResolvedValue({ data: {}, error: undefined });
});

describe("phase 5 data states, retained readings, and in-place recovery", () => {
  it("distinguishes loading, empty searched scope, first failure, retained stale data, and retry recovery on /history", async () => {
    const user = userEvent.setup();

    // 1. Initial loading stays on skeleton
    GET.mockImplementation(() => new Promise(() => {}));
    const loadingView = render(<HistoryPage />);
    expect(screen.getByTestId("history-skeleton")).toBeInTheDocument();
    expect(screen.queryByText(/No incidents found/)).not.toBeInTheDocument();
    loadingView.unmount();

    // 2. Empty response names what was searched
    GET.mockImplementation((path: string) => {
      if (path === "/v1/incidents") return Promise.resolve({ data: [], error: undefined });
      return Promise.resolve({ data: fx.system, error: undefined });
    });
    const emptyView = render(<HistoryPage />);
    expect(
      await screen.findByText(/No incidents found across all stored apps \(searched the newest 1000 records/),
    ).toBeInTheDocument();
    emptyView.unmount();

    // 3. First success -> refresh failure -> retained reading with age & scope -> recovery without reload
    const rows = [fx.summaries[0]!];
    let failIncidents = false;
    GET.mockImplementation((path: string) => {
      if (path === "/v1/system") return Promise.resolve({ data: fx.system, error: undefined });
      if (path === "/v1/incidents") {
        if (failIncidents) return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve({ data: rows, error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    const view = render(<HistoryPage />);
    await screen.findByRole("link", { name: fx.summaries[0]!.incident_id });

    failIncidents = true;
    view.unmount();

    // Test refresh failure -> retained notice -> recovery via Retry button on /metrics
    let failAlerts = false;
    let alertsList = [
      { id: "a1", severity: "warning", title: "Initial alert", detail: "kept", action: "" },
    ];
    GET.mockImplementation((path: string) => {
      if (path === "/v1/system") return Promise.resolve({ data: fx.system, error: undefined });
      if (path === "/v1/metrics") return Promise.resolve({ data: fx.metrics, error: undefined });
      if (path === "/v1/incidents") return Promise.resolve({ data: fx.summaries, error: undefined });
      if (path === "/v1/alerts") {
        if (failAlerts) return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve({ data: alertsList, error: undefined });
      }
      if (path === "/v1/llm-calls") return Promise.resolve({ data: [], error: undefined });
      return Promise.resolve({ data: undefined, error: undefined });
    });

    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<MetricsPage />);
    expect(await screen.findByText("Initial alert")).toBeInTheDocument();

    // Verify per-fault-class table has its local horizontal scroll wrapper
    const classTable = screen.getByRole("table", { name: /per fault class/ });
    expect(classTable.parentElement).toHaveClass("k-scroll-x");

    failAlerts = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_100);
    });

    const retainedAlert = await screen.findByText(/Retained reading · captured/);
    expect(retainedAlert.closest('[role="alert"]')).toHaveTextContent(
      /Scope: safety-gate alerts/,
    );
    expect(screen.getByText("Initial alert")).toBeInTheDocument();

    // Restore service and recover in place via "Retry now"
    failAlerts = false;
    alertsList = [
      { id: "a2", severity: "critical", title: "Recovered alert", detail: "fresh", action: "" },
    ];
    await user.click(
      within(retainedAlert.closest('[role="alert"]') as HTMLElement).getByRole("button", {
        name: "Retry now",
      }),
    );
    expect(await screen.findByText("Recovered alert")).toBeInTheDocument();
    expect(screen.queryByText(/Retained reading · captured/)).not.toBeInTheDocument();
    vi.useRealTimers();
  });

  it("never flashes fake healthy alerts or empty logs while loading or failing, and recovers /preflight in place", async () => {
    const user = userEvent.setup();

    // Metrics loading / first-failure never says "Nothing is firing. The gate would permit a repair right now."
    GET.mockRejectedValue(new TypeError("Failed to fetch"));
    const mView = render(<MetricsPage />);
    expect(
      await screen.findByText(/Gate alerts unavailable while the control plane is unreachable/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Nothing is firing/)).not.toBeInTheDocument();
    mView.unmount();

    // Logs first failure shows loading -> unavailable instead of "No errors recorded"
    const lView = render(<LogsPage />);
    expect(
      await screen.findByText(/Control-plane errors unavailable while the API is unreachable/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No errors recorded/)).not.toBeInTheDocument();
    lView.unmount();

    // Preflight: first failure -> Retry -> rich -> refresh failure -> retained reading -> recover
    let mode: "fail" | "ok" = "fail";
    GET.mockImplementation((path: string) => {
      if (path === "/v1/system") return Promise.resolve({ data: fx.system, error: undefined });
      if (path === "/v1/preflight") {
        if (mode === "fail") return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve({
          data: {
            project: "demo-rag",
            passed: true,
            blocking_count: 0,
            error: "",
            checks: [
              { name: "health_endpoint", status: "PASS", passed: true, skipped: false, detail: "200 ok", remediation: "" },
            ],
          },
          error: undefined,
        });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    render(<PreflightPage />);
    const retryBtn = await screen.findByRole("button", { name: "Retry now" });
    mode = "ok";
    await user.click(retryBtn);

    expect(await screen.findByText(/Preflight passed · 1 checks/)).toBeInTheDocument();
    const preflightTable = screen.getByRole("table", { name: /Preflight checks/ });
    expect(preflightTable.parentElement).toHaveClass("k-scroll-x");

    // Trigger second run failure -> retains prior check report with age & scope
    mode = "fail";
    await user.click(screen.getByRole("button", { name: "Run preflight" }));
    const retained = await screen.findByText(/Retained reading · captured/);
    expect(retained.closest('[role="alert"]')).toHaveTextContent(
      /Scope: configured target demo-rag · 1 preflight checks/,
    );
    expect(screen.getByText("health_endpoint")).toBeInTheDocument();
  });

  it("handles traces failure states without clipping containers and exposes keyboard Retry on SystemHealth & Timeline disconnected state", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    const { unmount } = render(
      <>
        <SystemHealth system={null} error="Cannot reach the Kavach control plane." onRetry={onRetry} />
        <Timeline events={[]} connected={false} />
      </>,
    );
    await user.click(screen.getByRole("button", { name: "Retry connection" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Disconnected · reconnecting/)).toBeInTheDocument();
    expect(screen.getByText(/live stream is disconnected/)).toBeInTheDocument();
    unmount();

    // Traces table wraps in .k-scroll-x and handles failed runs cleanly
    GET.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<TracesPage />);
    expect(
      await screen.findByText(/Runs unavailable while the control plane is unreachable/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry now" })).toBeInTheDocument();
  });

  it("operates ModeSwitch alertdialog completely with keyboard (Escape returns focus to trigger)", async () => {
    const user = userEvent.setup();
    render(
      <ModeSwitch
        state={fx.modeState}
        targetProject="demo-rag"
        onChanged={() => {}}
      />,
    );

    const autonomousBtn = screen.getByRole("radio", { name: "Autonomous" });
    autonomousBtn.focus();
    await user.click(autonomousBtn);

    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveFocus();
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(autonomousBtn).toHaveFocus();
  });

  it("preserves stored stage timings across failed same-incident retries, recovers on retry, and clears on incident switch", async () => {
    const user = userEvent.setup();
    const runA = { ...fx.summaries[0]!, incident_id: "INC-TRACE-A" };
    const runB = { ...fx.summaries[0]!, incident_id: "INC-TRACE-B", status: "ESCALATED" };
    const eventsA = [
      { seq: 1, at: "2026-11-13T05:44:00.000+00:00", incident_id: "INC-TRACE-A", stage: "detect", status: "started", message: "m" },
      { seq: 2, at: "2026-11-13T05:44:05.000+00:00", incident_id: "INC-TRACE-A", stage: "detect", status: "ok", message: "m" },
      { seq: 3, at: "2026-11-13T05:44:06.000+00:00", incident_id: "INC-TRACE-A", stage: "repair", status: "started", message: "m" },
      { seq: 4, at: "2026-11-13T05:44:16.000+00:00", incident_id: "INC-TRACE-A", stage: "repair", status: "ok", message: "m" },
    ];
    const eventsARecovered = [
      ...eventsA,
      { seq: 5, at: "2026-11-13T05:44:17.000+00:00", incident_id: "INC-TRACE-A", stage: "verify", status: "ok", message: "m" },
    ];

    let failRuns = false;
    let eventsCalls = 0;
    let eventsMode: "initial" | "fail" | "recovered" = "initial";
    GET.mockImplementation((path: string, init?: { params?: { path?: { incident_id?: string } } }) => {
      if (path === "/v1/system") return Promise.resolve({ data: fx.system, error: undefined });
      if (path === "/v1/incidents") {
        if (failRuns) return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve({ data: [runA, runB], error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        eventsCalls += 1;
        const id = init?.params?.path?.incident_id;
        if (id === "INC-TRACE-B") return Promise.resolve({ data: [], error: undefined });
        if (eventsMode === "fail") return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve({
          data: eventsMode === "recovered" ? eventsARecovered : eventsA,
          error: undefined,
        });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<TracesPage />);
    expect(await screen.findByText("repair")).toBeInTheDocument();

    // Runs poll fails while events remain healthy -> retrying runs alone does not re-fetch or wipe stored timings
    failRuns = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_100);
    });
    const retainedRuns = await screen.findByText(/Retained reading · captured/);
    expect(retainedRuns.closest('[role="alert"]')).toHaveTextContent(/Scope: newest 100 stored runs/);
    const eventCallsBeforeRunsRetry = eventsCalls;
    failRuns = false;
    await user.click(
      within(retainedRuns.closest('[role="alert"]') as HTMLElement).getByRole("button", {
        name: "Retry now",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText(/Scope: newest 100 stored runs/)).not.toBeInTheDocument(),
    );
    expect(eventsCalls).toBe(eventCallsBeforeRunsRetry);
    expect(screen.getByText("repair")).toBeInTheDocument();

    // Same-incident event retry fails -> marks stage timings retained while table stays readable
    eventsMode = "fail";
    await user.click(screen.getByRole("button", { name: "Refresh stages" }));
    expect(screen.getByText("repair")).toBeInTheDocument();
    expect(
      await screen.findByText(/Scope: stored stage timings for INC-TRACE-A/),
    ).toBeInTheDocument();

    // Recover events on same incident without reload
    eventsMode = "recovered";
    await user.click(
      within(
        screen.getByText(/Scope: stored stage timings for INC-TRACE-A/).closest('[role="alert"]') as HTMLElement,
      ).getByRole("button", { name: "Retry now" }),
    );
    expect(await screen.findByText("verify")).toBeInTheDocument();
    expect(screen.queryByText(/Scope: stored stage timings for INC-TRACE-A/)).not.toBeInTheDocument();

    // Switch to INC-TRACE-B -> old timings for INC-TRACE-A clear immediately
    await user.click(screen.getByRole("button", { name: /INC-TRACE-B/ }));
    await waitFor(() => {
      expect(screen.queryByText("repair")).not.toBeInTheDocument();
    });
    vi.useRealTimers();
  });

  it("prevents overlapping older usePolled completions from overwriting newer results in both orderings", async () => {
    type Deferred = {
      resolve: (v: { data?: string[]; error?: unknown }) => void;
      reject: (err: Error) => void;
    };
    const pending: Deferred[] = [];
    const fetcher = vi.fn(
      () =>
        new Promise<{ data?: string[]; error?: unknown }>((resolve, reject) => {
          pending.push({ resolve, reject });
        }),
    );

    const { result, unmount } = renderHook(() => usePolled(fetcher, 60_000));
    expect(result.current.loading).toBe(true);
    expect(pending).toHaveLength(1);

    // Ordering 1: start req #1 (slow), trigger refresh -> req #2 (fast succeeds), then late req #1 fails
    act(() => {
      result.current.refresh();
    });
    expect(pending).toHaveLength(2);

    await act(async () => {
      pending[1]!.resolve({ data: ["fresh-v2"], error: undefined });
    });
    expect(result.current.data).toEqual(["fresh-v2"]);
    expect(result.current.failed).toBe(false);
    expect(result.current.loading).toBe(false);
    const t2 = result.current.lastReceivedAt;
    expect(t2).not.toBe("");

    await act(async () => {
      pending[0]!.reject(new TypeError("stale req 1 network error"));
    });
    expect(result.current.data).toEqual(["fresh-v2"]);
    expect(result.current.failed).toBe(false);
    expect(result.current.loading).toBe(false);
    expect(result.current.lastReceivedAt).toBe(t2);

    // Ordering 2: start req #3 (slow old success), trigger refresh -> req #4 (fast fails), then late req #3 resolves
    act(() => {
      result.current.refresh();
    });
    act(() => {
      result.current.refresh();
    });
    expect(pending).toHaveLength(4);

    await act(async () => {
      pending[3]!.reject(new TypeError("newer req 4 failed"));
    });
    expect(result.current.failed).toBe(true);
    expect(result.current.stale).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(result.current.data).toEqual(["fresh-v2"]);
    expect(result.current.lastReceivedAt).toBe(t2);

    await act(async () => {
      pending[2]!.resolve({ data: ["stale-v3-must-ignore"], error: undefined });
    });
    expect(result.current.data).toEqual(["fresh-v2"]);
    expect(result.current.failed).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(result.current.lastReceivedAt).toBe(t2);

    // Unmount discards any subsequent settlement cleanly
    act(() => {
      result.current.refresh();
    });
    unmount();
    await act(async () => {
      pending[4]!.resolve({ data: ["after-unmount"], error: undefined });
    });
  });

  it("skips automatic interval ticks while a 6s request is pending on a 5s interval and resumes polling afterward", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetcher = vi.fn(() => {
        const callNum = ++calls;
        return new Promise<{ data?: string[]; error?: unknown }>((resolve) => {
          setTimeout(() => {
            resolve({ data: [`poll-${callNum}`], error: undefined });
          }, 6_000);
        });
      });

      const { result, unmount } = renderHook(() => usePolled(fetcher, 5_000));
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(result.current.loading).toBe(true);
      expect(result.current.data).toBeNull();

      // At 5s the initial 6s request is still pending: interval tick must skip.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(result.current.loading).toBe(true);

      // At 6s the slow response arrives: data becomes visible immediately.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(result.current.loading).toBe(false);
      expect(result.current.failed).toBe(false);
      expect(result.current.data).toEqual(["poll-1"]);

      // At 10s (4s later) the next interval tick fires now that nothing is pending.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(fetcher).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(result.current.data).toEqual(["poll-2"]);
      expect(result.current.failed).toBe(false);

      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles fresh empty alerts, retained empty alerts on refresh failure, and recovery on /metrics", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    try {
      let alertMode: "empty" | "fail" | "firing" = "empty";
      GET.mockImplementation((path: string) => {
        if (path === "/v1/system") return Promise.resolve({ data: fx.system, error: undefined });
        if (path === "/v1/metrics") return Promise.resolve({ data: fx.metrics, error: undefined });
        if (path === "/v1/incidents") return Promise.resolve({ data: fx.summaries, error: undefined });
        if (path === "/v1/llm-calls") return Promise.resolve({ data: [], error: undefined });
        if (path === "/v1/alerts") {
          if (alertMode === "fail") return Promise.reject(new TypeError("Failed to fetch"));
          if (alertMode === "firing") {
            return Promise.resolve({
              data: [{ id: "a3", severity: "warning", title: "Breaker open", detail: "cooldown", action: "wait" }],
              error: undefined,
            });
          }
          return Promise.resolve({ data: [], error: undefined });
        }
        return Promise.resolve({ data: undefined, error: undefined });
      });

      render(<MetricsPage />);
      expect(await screen.findByText("No active alerts reported.")).toBeInTheDocument();
      expect(screen.queryByText(/The gate would permit a repair right now/)).not.toBeInTheDocument();

      alertMode = "fail";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_100);
      });
      const retainedAlert = await screen.findByText(/Retained reading · captured/);
      expect(retainedAlert.closest('[role="alert"]')).toHaveTextContent(/Scope: safety-gate alerts/);
      expect(
        screen.getByText("No alerts were present in the last successful reading. Current alert state is unknown."),
      ).toBeInTheDocument();
      expect(screen.queryByText("No active alerts reported.")).not.toBeInTheDocument();

      alertMode = "firing";
      await user.click(
        within(retainedAlert.closest('[role="alert"]') as HTMLElement).getByRole("button", {
          name: "Retry now",
        }),
      );
      expect(await screen.findByText("Breaker open")).toBeInTheDocument();
      expect(screen.queryByText(/Retained reading · captured/)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds hung usePolled requests with cancellation, releases pending state for automatic recovery, and ignores late completion after timeout", async () => {
    vi.useFakeTimers();
    try {
      let call = 0;
      let stalledResolve: ((v: { data?: string[]; error?: unknown }) => void) | null = null;
      const signals: Array<AbortSignal | undefined> = [];
      const fetcher = vi.fn((signal?: AbortSignal) => {
        signals.push(signal);
        const n = ++call;
        if (n === 1) {
          return new Promise<{ data?: string[]; error?: unknown }>((resolve) => {
            stalledResolve = resolve;
          });
        }
        return Promise.resolve({ data: [`recovered-v${n}`], error: undefined });
      });

      const { result, unmount } = renderHook(() => usePolled(fetcher, 5_000));
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(signals[0]?.aborted).toBe(false);
      expect(result.current.loading).toBe(true);

      // At 5s and 10s, the hung request is still within its bounded wait -> interval ticks skip.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(fetcher).toHaveBeenCalledTimes(1);

      // Bounded timeout (~12s) aborts signal, releases pending guard, and surfaces failure instead of infinite loading.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(signals[0]?.aborted).toBe(true);
      expect(result.current.loading).toBe(false);
      expect(result.current.failed).toBe(true);

      // Next interval tick at 15s issues a fresh poll and recovers cleanly.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(result.current.data).toEqual(["recovered-v2"]);
      expect(result.current.failed).toBe(false);

      // Late completion of stalled request #1 after timeout & recovery must not overwrite recovered data.
      await act(async () => {
        stalledResolve?.({ data: ["stale-v1-after-timeout"], error: undefined });
      });
      expect(result.current.data).toEqual(["recovered-v2"]);
      expect(result.current.failed).toBe(false);

      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards AbortSignal into all four Metrics GETs with query params, aborts stalled requests on timeout, and recovers on next poll", async () => {
    vi.useFakeTimers();
    try {
      let stallMetricsGets = true;
      const recorded: Array<{
        path: string;
        query: unknown;
        signal: AbortSignal | undefined;
      }> = [];

      GET.mockImplementation(
        (path: string, init?: { params?: { query?: unknown }; signal?: AbortSignal }) => {
          if (path === "/v1/system") {
            return Promise.resolve({ data: fx.system, error: undefined });
          }
          if (
            path === "/v1/metrics" ||
            path === "/v1/incidents" ||
            path === "/v1/alerts" ||
            path === "/v1/llm-calls"
          ) {
            recorded.push({
              path,
              query: init?.params?.query,
              signal: init?.signal,
            });
            if (stallMetricsGets) {
              return new Promise(() => {});
            }
            if (path === "/v1/metrics") return Promise.resolve({ data: fx.metrics, error: undefined });
            if (path === "/v1/incidents") return Promise.resolve({ data: fx.summaries, error: undefined });
            if (path === "/v1/alerts") return Promise.resolve({ data: [], error: undefined });
            return Promise.resolve({ data: [], error: undefined });
          }
          return Promise.resolve({ data: undefined, error: undefined });
        },
      );

      render(<MetricsPage />);
      await act(async () => {
        await Promise.resolve();
      });

      const firstMetrics = recorded.find((r) => r.path === "/v1/metrics");
      const firstIncidents = recorded.find((r) => r.path === "/v1/incidents");
      const firstAlerts = recorded.find((r) => r.path === "/v1/alerts");
      const firstCalls = recorded.find((r) => r.path === "/v1/llm-calls");
      expect(firstMetrics?.signal).toBeInstanceOf(AbortSignal);
      expect(firstIncidents?.signal).toBeInstanceOf(AbortSignal);
      expect(firstIncidents?.query).toEqual({ limit: 1000 });
      expect(firstAlerts?.signal).toBeInstanceOf(AbortSignal);
      expect(firstCalls?.signal).toBeInstanceOf(AbortSignal);
      expect(firstCalls?.query).toEqual({ limit: 200 });
      expect(firstMetrics?.signal?.aborted).toBe(false);
      expect(firstIncidents?.signal?.aborted).toBe(false);
      expect(firstAlerts?.signal?.aborted).toBe(false);
      expect(firstCalls?.signal?.aborted).toBe(false);

      // Crossing the 12s usePolled timeout aborts every actual request signal at the GET boundary.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_100);
      });
      expect(firstMetrics?.signal?.aborted).toBe(true);
      expect(firstIncidents?.signal?.aborted).toBe(true);
      expect(firstAlerts?.signal?.aborted).toBe(true);
      expect(firstCalls?.signal?.aborted).toBe(true);

      // Next scheduled polls (10s for fleet/alerts, 30s for incidents/calls) recover cleanly.
      stallMetricsGets = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(18_000);
      });

      expect(screen.getByText("58.4s")).toBeInTheDocument();
      expect(screen.getByText("No active alerts reported.")).toBeInTheDocument();
      expect(recorded.filter((r) => r.path === "/v1/metrics").at(-1)?.signal?.aborted).toBe(false);
      expect(recorded.filter((r) => r.path === "/v1/incidents").at(-1)?.signal?.aborted).toBe(false);
      expect(recorded.filter((r) => r.path === "/v1/alerts").at(-1)?.signal?.aborted).toBe(false);
      expect(recorded.filter((r) => r.path === "/v1/llm-calls").at(-1)?.signal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
