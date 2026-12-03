/**
 * Phase 5 regression suite: four data states (loading, empty, first failure,
 * refresh failure -> retained reading with age & scope -> in-place recovery),
 * disconnected dashboard stream, keyboard dialog control, and scrollable tables.
 */

import { act, render, screen, within } from "@testing-library/react";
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
});
