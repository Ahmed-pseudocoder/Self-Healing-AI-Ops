/**
 * The console's safety surface: the mode switch, the approval panel, and the
 * fleet readouts.
 *
 * The assertions that matter are the refusals — approve disabled until the
 * plan is read, reject disabled without a reason, autonomous confirmed before
 * it takes effect, and a null rate never rendered as a zero.
 */

import { StrictMode, useState } from "react";

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import OperationsPage from "@/app/page";
import { ApprovalPanel } from "@/components/safety/ApprovalPanel";
import { AutoCheckSwitch } from "@/components/safety/AutoCheckSwitch";
import { ModeSwitch } from "@/components/safety/ModeSwitch";
import { SystemHealth } from "@/components/safety/SystemHealth";
import type { Incident, IncidentSummary, ModeState } from "@/lib/api";

import * as fx from "./fixtures";
import { lastSocket } from "./setup";

/**
 * Zero network, enforced rather than hoped for. Clicking a mode segment or an
 * approve button calls the generated client, and an unstubbed call reaches
 * localhost:8080 for real — which it did on the first run of this file.
 */
// `vi.hoisted` because `vi.mock` is lifted to the top of the file, above any
// plain `const` — which is exactly how this failed the first time.
const { GET, PUT, POST } = vi.hoisted(() => ({
  GET: vi.fn(),
  PUT: vi.fn(),
  POST: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { GET, PUT, POST } };
});

beforeEach(() => {
  GET.mockReset().mockResolvedValue({ data: undefined, error: undefined });
  PUT.mockReset().mockResolvedValue({ data: fx.modeState, error: undefined });
  POST.mockReset().mockResolvedValue({ data: {}, error: undefined });
});

/** jsdom gives every element zero height, so nothing is ever "scrolled to the
 *  end" by default. This makes the plan region report a real geometry. */
function makeScrollable(el: HTMLElement, atEnd: boolean): void {
  Object.defineProperty(el, "scrollHeight", { value: 400, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: 200, configurable: true });
  Object.defineProperty(el, "scrollTop", {
    value: atEnd ? 200 : 0,
    configurable: true,
  });
}

// --- automatic checks (ADR 0032) -------------------------------------------

describe("automatic checks switch", () => {
  const off = { enabled: false, every_s: 300, next_at: null, last_at: null, last_result: "" };

  it("starts off, and one click switches it on", async () => {
    const user = userEvent.setup();
    GET.mockResolvedValue({ data: off, error: undefined });
    PUT.mockResolvedValue({
      data: { ...off, enabled: true, next_at: "2026-11-19T10:00:05+00:00" },
      error: undefined,
    });
    render(<AutoCheckSwitch mode="APPROVAL" />);

    const toggle = await screen.findByRole("switch", { name: "Automatic checks" });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toHaveAttribute("aria-checked", "false");
    await user.click(toggle);

    expect(PUT).toHaveBeenCalledWith("/v1/auto-check", { body: { enabled: true } });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).toHaveTextContent("On · every 5 min");
    expect(screen.getByText(/never while a plan waits for approval/)).toBeInTheDocument();
  });

  it("says what the last check did, and warns that Autonomous acts unasked", async () => {
    GET.mockResolvedValue({
      data: { ...off, enabled: true, last_at: "2026-11-19T10:05:00+00:00",
              last_result: "skipped: 1 plan(s) waiting for approval (INC-7)" },
      error: undefined,
    });
    render(<AutoCheckSwitch mode="AUTONOMOUS" />);
    expect(await screen.findByText(/Last: skipped: 1 plan\(s\) waiting/)).toHaveTextContent("at 10:05 UTC");
    expect(screen.getByText(/low-risk repair it finds runs without asking/)).toBeInTheDocument();
  });
});

// --- the mode switch --------------------------------------------------------

describe("mode switch", () => {
  function Harness({ initial }: { initial: ModeState }) {
    const [state, setState] = useState(initial);
    return <ModeSwitch state={state} onChanged={setState} />;
  }

  it("renders all three modes as a radio group", () => {
    render(<ModeSwitch state={fx.modeState} onChanged={() => {}} />);
    const group = screen.getByRole("radiogroup");
    expect(within(group).getAllByRole("radio")).toHaveLength(3);
    expect(screen.getByRole("radio", { name: "Approval" })).toBeChecked();
  });

  it("says the mode is enforced, which it now is", () => {
    render(<ModeSwitch state={fx.modeState} onChanged={() => {}} />);
    expect(screen.getByText("enforced")).toBeInTheDocument();
    expect(screen.getByText("yes")).toBeInTheDocument();
  });

  it("names what an empty allow-list means instead of showing nothing", () => {
    render(
      <ModeSwitch
        state={{ ...fx.modeState, allowed_actions: [] }}
        onChanged={() => {}}
      />,
    );
    expect(
      screen.getByText(/an empty allow-list denies everything/),
    ).toBeInTheDocument();
  });

  it("confirms before switching INTO autonomous, listing what it enables", async () => {
    const user = userEvent.setup();
    render(<Harness initial={fx.modeState} />);

    await user.click(screen.getByRole("radio", { name: "Autonomous" }));

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText(/Switch to autonomous\?/)).toBeInTheDocument();
    // The operator is told exactly which actions become auto-executable.
    expect(within(dialog).getByText("rollback_config")).toBeInTheDocument();
    // And it has NOT taken effect yet.
    expect(screen.getByRole("radio", { name: "Approval" })).toBeChecked();
  });

  it("can be cancelled, leaving the mode untouched", async () => {
    const user = userEvent.setup();
    render(<Harness initial={fx.modeState} />);
    await user.click(screen.getByRole("radio", { name: "Autonomous" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Approval" })).toBeChecked();
  });

  it("does not confirm when moving toward caution", async () => {
    const user = userEvent.setup();
    render(
      <Harness initial={{ ...fx.modeState, mode: "AUTONOMOUS" }} />,
    );
    await user.click(screen.getByRole("radio", { name: "Simulation" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    // It applies immediately instead: moving toward caution never asks.
    await waitFor(() =>
      expect(PUT).toHaveBeenCalledWith("/v1/mode", {
        body: { mode: "SIMULATION" },
      }),
    );
  });

  it("only applies autonomous after the confirmation is accepted", async () => {
    const user = userEvent.setup();
    render(<Harness initial={fx.modeState} />);

    await user.click(screen.getByRole("radio", { name: "Autonomous" }));
    expect(PUT).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Enable autonomous" }));
    await waitFor(() =>
      expect(PUT).toHaveBeenCalledWith("/v1/mode", {
        body: { mode: "AUTONOMOUS" },
      }),
    );
  });

  // A dead control plane makes `api.PUT` REJECT, not resolve with an error.
  // The busy flag used to be cleared only on the resolve path.
  it("re-enables the modes and says why when the control plane is unreachable", async () => {
    const user = userEvent.setup();
    PUT.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<Harness initial={{ ...fx.modeState, mode: "AUTONOMOUS" }} />);

    await user.click(screen.getByRole("radio", { name: "Simulation" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Cannot reach the Kavach control plane/,
    );
    expect(screen.getByRole("radio", { name: "Simulation" })).toBeEnabled();
  });

  it("shows the manifest value when the mode was overridden", () => {
    render(
      <ModeSwitch
        state={{ ...fx.modeState, mode: "AUTONOMOUS", overridden: true }}
        onChanged={() => {}}
      />,
    );
    expect(screen.getByText(/overridden for this process/)).toBeInTheDocument();
  });
});

// --- the approval panel -----------------------------------------------------

describe("approval panel", () => {
  it("disables approve until the plan has been read to its end", async () => {
    const user = userEvent.setup();
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);

    const approve = screen.getByRole("button", { name: "Approve repair" });
    expect(approve).toBeDisabled();
    expect(screen.getByText(/Scroll the plan to its end/)).toBeInTheDocument();

    const plan = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan, true);
    await user.click(plan);
    fireEvent.scroll(plan);

    await waitFor(() => expect(approve).toBeEnabled());
  });

  it("stays disabled when the plan is scrolled but not to the end", async () => {
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    const plan = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan, false);
    fireEvent.scroll(plan);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeDisabled(),
    );
  });

  it("never blocks rejection on having read the plan", () => {
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    expect(screen.getByRole("button", { name: "Reject" })).toBeEnabled();
  });

  it("requires a reason before a rejection can be sent", async () => {
    const user = userEvent.setup();
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);

    await user.click(screen.getByRole("button", { name: "Reject" }));
    const send = screen.getByRole("button", { name: "Reject repair" });
    expect(send).toBeDisabled();

    await user.type(screen.getByLabelText(/Why are you refusing/), "deliberate change");
    expect(send).toBeEnabled();
  });

  it("sends the approval to the incident it is showing", async () => {
    const user = userEvent.setup();
    const onDecided = vi.fn();
    POST.mockResolvedValueOnce({
      data: {
        incident_id: "INC-110234",
        started_at: "2026-10-16T11:03:00+00:00",
        mode: "APPROVAL",
        rca_enabled: true,
        approved_from: "INC-110233",
      },
      error: undefined,
    });
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={onDecided} />);

    const plan = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan, true);
    fireEvent.scroll(plan);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    expect(POST).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));

    expect(POST).toHaveBeenCalledWith("/v1/incidents/{incident_id}/approve", {
      params: { path: { incident_id: "INC-110233" } },
    });
    await waitFor(() => expect(onDecided).toHaveBeenCalled());
  });

  it("sends the rejection reason, which the backend also requires", async () => {
    const user = userEvent.setup();
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);

    await user.click(screen.getByRole("button", { name: "Reject" }));
    await user.type(screen.getByLabelText(/Why are you refusing/), "looks deliberate");
    await user.click(screen.getByRole("button", { name: "Reject repair" }));

    expect(POST).toHaveBeenCalledWith("/v1/incidents/{incident_id}/reject", {
      params: { path: { incident_id: "INC-110233" } },
      body: { reason: "looks deliberate" },
    });
  });

  // It said "the sandbox is not implemented yet" long after it was built.
  it("says truthfully whether the plan was tried in a sandbox", () => {
    const { unmount } = render(
      <ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />,
    );
    expect(screen.getByText(/Not tried in a sandbox. Only AI-written patches are/)).toBeInTheDocument();
    expect(screen.queryByText(/not implemented/)).not.toBeInTheDocument();
    unmount();
    const patch = { ...fx.awaitingIncident, action: { ...fx.awaitingIncident.action!, action: "apply_patch" } };
    render(<ApprovalPanel incident={patch} onDecided={() => {}} />);
    expect(screen.getByText(/^Passed. The patch was applied to an isolated copy/)).toBeInTheDocument();
  });

  it("shows the plan in the fixed order, inverse included", () => {
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    const headings = screen
      .getAllByRole("heading", { level: 4 })
      .map((h) => h.textContent);
    expect(headings).toEqual([
      "Diagnosis",
      "Proposed change",
      "Sandbox",
      "Why it stopped here",
      "undo:",
    ]);
  });

  // ADR 0025: an approval binds to the plan it approved. The old copy said
  // "you are approving the decision, not a frozen diff", which stopped being
  // true when a changed plan started being parked again instead of run.
  it("says the approval holds only for this exact plan", () => {
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    expect(
      screen.getByText(/This exact plan runs only if\s+it still matches/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/not a frozen diff/)).not.toBeInTheDocument();
  });

  it("re-enables approve and says why when the control plane is unreachable", async () => {
    const user = userEvent.setup();
    const onDecided = vi.fn();
    POST.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={onDecided} />);

    const plan = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan, true);
    fireEvent.scroll(plan);
    const approve = screen.getByRole("button", { name: "Approve repair" });
    await waitFor(() => expect(approve).toBeEnabled());
    await user.click(approve);
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Cannot reach the Kavach control plane/,
    );
    expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeEnabled();
    expect(onDecided).not.toHaveBeenCalled();
  });

  it("re-enables reject and says why when the control plane is unreachable", async () => {
    const user = userEvent.setup();
    POST.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);

    await user.click(screen.getByRole("button", { name: "Reject" }));
    await user.type(screen.getByLabelText(/Why are you refusing/), "looks deliberate");
    await user.click(screen.getByRole("button", { name: "Reject repair" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Cannot reach the Kavach control plane/,
    );
    expect(screen.getByRole("button", { name: "Reject repair" })).toBeEnabled();
  });

  // Four loose flags allowed "left the reject form while the rejection was in
  // flight": Back stayed clickable during the request.
  it("keeps the reject form while the rejection is being sent", async () => {
    const user = userEvent.setup();
    let answer: (v: unknown) => void = () => {};
    POST.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);

    await user.click(screen.getByRole("button", { name: "Reject" }));
    await user.type(screen.getByLabelText(/Why are you refusing/), "looks deliberate");
    await user.click(screen.getByRole("button", { name: "Reject repair" }));

    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject repair" })).toBeDisabled();
    answer({ error: { detail: "no" } });
    expect(await screen.findByRole("alert")).toHaveTextContent(/refused the rejection/);
    // A refused send returns to the form, not to the approve/reject choice.
    expect(screen.getByRole("button", { name: "Back" })).toBeEnabled();
  });

  it("shows the risk tier and why the gate stopped", () => {
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    expect(screen.getByText("Medium")).toBeInTheDocument();
    expect(
      screen.getByText(/REQUIRE_APPROVAL under APPROVAL/),
    ).toBeInTheDocument();
  });

  it("enables approve without scrolling when a measured short plan fits without overflow", async () => {
    const planRect = new WeakMap<HTMLElement, { scrollHeight: number; clientHeight: number; scrollTop: number }>();
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const origScrollTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTop");

    Object.defineProperty(HTMLDivElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLDivElement) {
        if (this.getAttribute("aria-label")?.startsWith("Proposed plan")) {
          return planRect.get(this)?.scrollHeight ?? 160;
        }
        return origScrollHeight?.get ? origScrollHeight.get.call(this) : 0;
      },
    });
    Object.defineProperty(HTMLDivElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLDivElement) {
        if (this.getAttribute("aria-label")?.startsWith("Proposed plan")) {
          return planRect.get(this)?.clientHeight ?? 220;
        }
        return origClientHeight?.get ? origClientHeight.get.call(this) : 0;
      },
    });

    try {
      render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
      );
      expect(screen.queryByText(/Scroll the plan to its end/)).not.toBeInTheDocument();
    } finally {
      if (origScrollHeight) Object.defineProperty(HTMLDivElement.prototype, "scrollHeight", origScrollHeight);
      else delete (HTMLDivElement.prototype as unknown as Record<string, unknown>).scrollHeight;
      if (origClientHeight) Object.defineProperty(HTMLDivElement.prototype, "clientHeight", origClientHeight);
      else delete (HTMLDivElement.prototype as unknown as Record<string, unknown>).clientHeight;
      if (origScrollTop) Object.defineProperty(HTMLDivElement.prototype, "scrollTop", origScrollTop);
    }
  });

  it("keeps approve disabled when the plan container has zero height or is hidden", () => {
    const { unmount } = render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    // Default jsdom gives 0/0.
    expect(screen.getByRole("button", { name: "Approve repair" })).toBeDisabled();
    unmount();

    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    const plan = screen.getByLabelText(/Proposed plan/);
    Object.defineProperty(plan, "scrollHeight", { value: 180, configurable: true });
    Object.defineProperty(plan, "clientHeight", { value: 0, configurable: true });
    fireEvent.scroll(plan);
    expect(screen.getByRole("button", { name: "Approve repair" })).toBeDisabled();
  });

  it("re-evaluates the reading gate when container layout resizes from overflowing to fully visible", async () => {
    let observerCb: ResizeObserverCallback | null = null;
    const observe = vi.fn();
    const disconnect = vi.fn();
    const origResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        observerCb = cb;
      }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    } as unknown as typeof ResizeObserver;

    try {
      render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
      const plan = screen.getByLabelText(/Proposed plan/);
      makeScrollable(plan, false); // 400 > 200, scrollTop 0
      act(() => {
        observerCb?.([], {} as ResizeObserver);
      });
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeDisabled();

      // Container expands so the whole 400px plan fits inside 420px without scrolling.
      Object.defineProperty(plan, "clientHeight", { value: 420, configurable: true });
      act(() => {
        observerCb?.([], {} as ResizeObserver);
      });
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
      );
    } finally {
      globalThis.ResizeObserver = origResizeObserver;
    }
  });

  it("scopes gate, reject draft, and errors to the selected incident on the dashboard while preserving same-incident polls", async () => {
    const user = userEvent.setup();
    const awaitingA: Incident = { ...fx.awaitingIncident, incident_id: "INC-110233" };
    const awaitingB: Incident = {
      ...fx.awaitingIncident,
      incident_id: "INC-220400",
      fault_class: "F01",
      fault_name: "endpoint_outage",
      planned_action: "switch_llm_endpoint",
      action: {
        ...fx.awaitingIncident.action!,
        incident_id: "INC-220400",
        action: "switch_llm_endpoint",
        risk_tier: "LOW",
        requested_settings: { llm_base_url: "http://ollama-backup:21435" },
        inverse_settings: { llm_base_url: "http://ollama-primary:21434" },
      },
      decision: {
        ...fx.awaitingIncident.decision!,
        action: "switch_llm_endpoint",
        risk_tier: "LOW",
        reasons: ["mode_policy: REQUIRE_APPROVAL under APPROVAL for a LOW-risk action"],
      },
    };
    const summaryList: IncidentSummary[] = [
      {
        incident_id: "INC-110233",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: awaitingA.detected_at,
        resolved_at: "",
        fault_class: "F06",
        fault_name: "retrieval_collapse",
        service: "backend",
        diagnosed_by: "llm_rca",
        outcome: awaitingA.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
      {
        incident_id: "INC-220400",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: "2026-10-16T12:04:00+00:00",
        resolved_at: "",
        fault_class: "F01",
        fault_name: "endpoint_outage",
        service: "backend",
        diagnosed_by: "deterministic",
        outcome: awaitingB.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
    ];

    let pollCount = 0;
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
      if (path === "/v1/incidents") return Promise.resolve({ data: summaryList, error: undefined });
      if (path === "/v1/incidents/{incident_id}") {
        const id = init?.params?.path?.incident_id;
        if (id === "INC-110233") {
          pollCount += 1;
          return Promise.resolve({
            data: { ...awaitingA, outcome: `poll-${pollCount}` },
            error: undefined,
          });
        }
        if (id === "INC-220400") return Promise.resolve({ data: awaitingB, error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    render(<OperationsPage />);

    // Wait for incident A's ApprovalPanel
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector).findByText(/^rollback_config:/);

    // Read A to the end -> Approve enabled
    const planA = within(inspector).getByLabelText(/Proposed plan/);
    makeScrollable(planA, true);
    fireEvent.scroll(planA);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );

    // Trigger an error on A (dropped connection) -> reconciles via GET without repeating POST
    POST.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await user.click(within(inspector).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector).getByRole("button", { name: "Confirm approval" }));
    expect(await within(inspector).findByRole("alert")).toHaveTextContent(/still awaiting approval/);
    expect(POST).toHaveBeenCalledTimes(1);

    // Open reject form and type a draft for A
    await user.click(within(inspector).getByRole("button", { name: "Reject" }));
    const reasonBoxA = within(inspector).getByLabelText(/Why are you refusing/);
    await user.type(reasonBoxA, "hold for A");
    expect(reasonBoxA).toHaveValue("hold for A");

    // Simulate live poll/refresh of the SAME incident A -> draft and readToEnd stay intact
    const callsBeforePoll = pollCount;
    act(() => {
      lastSocket()?.receive({
        seq: 1,
        at: "2026-10-16T11:02:40.000+00:00",
        incident_id: "INC-110233",
        stage: "gate",
        status: "ok",
        message: "still awaiting",
      });
    });
    await waitFor(() => expect(pollCount).toBeGreaterThan(callsBeforePoll));
    expect(within(inspector).getByLabelText(/Why are you refusing/)).toHaveValue("hold for A");
    await user.click(within(inspector).getByRole("button", { name: "Back" }));
    expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled();

    // Re-open reject with draft before switching A -> B
    await user.click(within(inspector).getByRole("button", { name: "Reject" }));
    expect(within(inspector).getByLabelText(/Why are you refusing/)).toHaveValue("hold for A");

    // Switch on the dashboard to pending incident B -> B must reset gate, draft, and error
    const stream = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
    await user.click(within(stream).getByRole("button", { name: /INC-220400/ }));
    await within(inspector).findByText(/^switch_llm_endpoint:/);

    expect(within(inspector).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(inspector).queryByLabelText(/Why are you refusing/)).not.toBeInTheDocument();
    expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeDisabled();

    await user.click(within(inspector).getByRole("button", { name: "Reject" }));
    expect(within(inspector).getByLabelText(/Why are you refusing/)).toHaveValue("");
  });

  it("wraps long settings and inverse values and keeps whitespace-only rejection disabled", async () => {
    const user = userEvent.setup();
    const longIncident: Incident = {
      ...fx.awaitingIncident,
      action: {
        ...fx.awaitingIncident.action!,
        requested_settings: {
          llm_base_url: "http://very-long-internal-cluster-endpoint-name.example.internal:21435/v1/models",
        },
        inverse_settings: {
          llm_base_url: "http://very-long-primary-cluster-endpoint-name.example.internal:21434/v1/models",
        },
      },
    };
    render(<ApprovalPanel incident={longIncident} onDecided={() => {}} />);

    const proposedText = screen.getByText(/^rollback_config:/);
    const undoText = screen.getByText(
      /^\{"llm_base_url":"http:\/\/very-long-primary-cluster-endpoint-name/,
    );
    expect(proposedText).toHaveStyle({ overflowWrap: "anywhere" });
    expect(undoText).toHaveStyle({ overflowWrap: "anywhere" });

    await user.click(screen.getByRole("button", { name: "Reject" }));
    await user.type(screen.getByLabelText(/Why are you refusing/), "   ");
    expect(screen.getByRole("button", { name: "Reject repair" })).toBeDisabled();
  });

  it("does not disconnect ResizeObserver when polling refreshes the same incident", () => {
    const origResizeObserver = globalThis.ResizeObserver;
    const observe = vi.fn();
    const disconnect = vi.fn();
    try {
      class SpyResizeObserver {
        observe = observe;
        unobserve = vi.fn();
        disconnect = disconnect;
      }
      globalThis.ResizeObserver = SpyResizeObserver as unknown as typeof ResizeObserver;

      const { rerender } = render(
        <ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />,
      );
      expect(observe).toHaveBeenCalledTimes(1);
      expect(disconnect).not.toHaveBeenCalled();

      // Ordinary poll constructs fresh `action` and `decision` objects with identical values.
      rerender(
        <ApprovalPanel
          incident={{
            ...fx.awaitingIncident,
            outcome: "poll-2",
            action: { ...fx.awaitingIncident.action! },
            decision: {
              ...fx.awaitingIncident.decision!,
              reasons: [...fx.awaitingIncident.decision!.reasons],
            },
          }}
          onDecided={() => {}}
        />,
      );
      expect(observe).toHaveBeenCalledTimes(1);
      expect(disconnect).not.toHaveBeenCalled();
    } finally {
      globalThis.ResizeObserver = origResizeObserver;
    }
  });

  it("requires confirmation, supports Cancel and Escape with focus restoration, and sends only one POST on repeated confirms", async () => {
    const user = userEvent.setup();
    let finishApprove: (v: unknown) => void = () => {};
    POST.mockImplementationOnce(
      () => new Promise((resolve) => { finishApprove = resolve; }),
    );
    const onDecided = vi.fn();
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={onDecided} />);

    const plan = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan, true);
    fireEvent.scroll(plan);
    const trigger = screen.getByRole("button", { name: "Approve repair" });
    await waitFor(() => expect(trigger).toBeEnabled());

    // Open confirmation -> zero POSTs yet, shows incident id, action, authorization; Cancel returns focus.
    await user.click(trigger);
    expect(POST).not.toHaveBeenCalled();
    const confirmRegion = screen.getByRole("region", { name: /Confirm repair approval/ });
    expect(confirmRegion).toHaveFocus();
    expect(within(confirmRegion).getByText("INC-110233")).toBeInTheDocument();
    expect(within(confirmRegion).getByText(/rollback_config/)).toBeInTheDocument();
    expect(within(confirmRegion).getByText(/Authorizes a new healing run/)).toBeInTheDocument();

    await user.click(within(confirmRegion).getByRole("button", { name: "Cancel" }));
    expect(POST).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toHaveFocus(),
    );

    // Re-open -> Escape dismisses confirmation without sending and returns focus.
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    expect(screen.getByRole("region", { name: /Confirm repair approval/ })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(POST).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toHaveFocus(),
    );

    // Confirm -> sends exactly one POST even if clicked repeatedly, ignores Escape mid-flight.
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    const confirmBtn = screen.getByRole("button", { name: "Confirm approval" });
    await user.click(confirmBtn);
    await user.click(screen.getByRole("button", { name: "Approving…" }));
    await user.keyboard("{Escape}");

    expect(POST).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Approving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    finishApprove({
      data: {
        incident_id: "INC-110234",
        started_at: "2026-10-16T11:03:00+00:00",
        mode: "APPROVAL",
        rca_enabled: true,
        approved_from: "INC-110233",
      },
      error: undefined,
    });
    await waitFor(() => expect(onDecided).toHaveBeenCalledTimes(1));
  });

  it("keeps approval links and rejection feedback visible on the dashboard after ApprovalPanel unmounts", async () => {
    const user = userEvent.setup();
    let currentAwaiting: Incident = { ...fx.awaitingIncident, incident_id: "INC-110233" };
    const fixRun: Incident = {
      ...fx.resolvedIncident,
      incident_id: "INC-110234",
      status: "RUNNING",
      awaiting_approval: false,
      outcome: "healing started",
    };

    const configureRoutes = (rows: IncidentSummary[]) => {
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
        if (path === "/v1/incidents") return Promise.resolve({ data: rows, error: undefined });
        if (path === "/v1/incidents/{incident_id}") {
          const id = init?.params?.path?.incident_id;
          if (id === "INC-110233") return Promise.resolve({ data: currentAwaiting, error: undefined });
          if (id === "INC-110234") return Promise.resolve({ data: fixRun, error: undefined });
        }
        if (path === "/v1/incidents/{incident_id}/events") {
          return Promise.resolve({ data: [], error: undefined });
        }
        return Promise.resolve({
        data: undefined,
        error: undefined,
        response: new Response(null, { status: 204 }),
      });
      });
    };

    configureRoutes([
      {
        incident_id: "INC-110233",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: fx.awaitingIncident.detected_at,
        resolved_at: "",
        fault_class: "F06",
        fault_name: "retrieval_collapse",
        service: "backend",
        diagnosed_by: "llm_rca",
        outcome: fx.awaitingIncident.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
    ]);

    const { unmount } = render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector).findByText(/^rollback_config:/);

    const plan = within(inspector).getByLabelText(/Proposed plan/);
    makeScrollable(plan, true);
    fireEvent.scroll(plan);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );

    POST.mockImplementationOnce(() => {
      currentAwaiting = {
        ...currentAwaiting,
        status: "APPROVED",
        awaiting_approval: false,
        outcome: "approved by the operator; the fix runs as INC-110234",
      };
      return Promise.resolve({
        data: {
          incident_id: "INC-110234",
          started_at: "2026-10-16T11:03:00+00:00",
          mode: "APPROVAL",
          rca_enabled: true,
          approved_from: "INC-110233",
        },
        error: undefined,
      });
    });

    await user.click(within(inspector).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector).getByRole("button", { name: "Confirm approval" }));

    // ApprovalPanel disappears cleanly while accessible feedback & link survive.
    await waitFor(() =>
      expect(within(inspector).queryByRole("heading", { name: /Approval required/ })).not.toBeInTheDocument(),
    );
    const status = await within(inspector).findByRole("status", { name: /Decision update for INC-110233/ });
    expect(status).toHaveTextContent(/Approval recorded for INC-110233/);
    await waitFor(() => expect(status).toHaveFocus());
    const link = within(status).getByRole("link", { name: /Open follow-up run INC-110234/ });
    expect(link).toHaveAttribute("href", "/?incident=INC-110234");
    await user.click(link);
    await waitFor(() =>
      expect(GET).toHaveBeenCalledWith("/v1/incidents/{incident_id}", {
        params: { path: { incident_id: "INC-110234" } },
      }),
    );

    unmount();

    // Rejection feedback also survives ApprovalPanel unmounting.
    currentAwaiting = { ...fx.awaitingIncident, incident_id: "INC-110233" };
    configureRoutes([
      {
        incident_id: "INC-110233",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: fx.awaitingIncident.detected_at,
        resolved_at: "",
        fault_class: "F06",
        fault_name: "retrieval_collapse",
        service: "backend",
        diagnosed_by: "llm_rca",
        outcome: fx.awaitingIncident.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
    ]);
    render(<OperationsPage />);
    const inspector2 = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector2).findByText(/^rollback_config:/);

    POST.mockImplementationOnce(() => {
      currentAwaiting = {
        ...currentAwaiting,
        status: "ESCALATED",
        awaiting_approval: false,
        escalation_reason: "rejected by operator: expected change",
        outcome: "not executed; the operator refused the plan",
      };
      return Promise.resolve({
        data: undefined,
        error: undefined,
        response: new Response(null, { status: 204 }),
      });
    });

    await user.click(within(inspector2).getByRole("button", { name: "Reject" }));
    await user.type(within(inspector2).getByLabelText(/Why are you refusing/), "expected change");
    await user.click(within(inspector2).getByRole("button", { name: "Reject repair" }));

    await waitFor(() =>
      expect(within(inspector2).queryByRole("heading", { name: /Approval required/ })).not.toBeInTheDocument(),
    );
    const rejStatus = await within(inspector2).findByRole("status", { name: /Decision update for INC-110233/ });
    expect(rejStatus).toHaveTextContent(/Refusal recorded for INC-110233/);
    await waitFor(() => expect(rejStatus).toHaveFocus());
  });

  it("shows accessible approval and rejection toasts without double announcements or focus theft across incident switches", async () => {
    const user = userEvent.setup();
    let awaitingA: Incident = { ...fx.awaitingIncident, incident_id: "INC-110233" };
    const awaitingB: Incident = {
      ...fx.awaitingIncident,
      incident_id: "INC-220400",
      fault_class: "F01",
      fault_name: "endpoint_outage",
      planned_action: "switch_llm_endpoint",
      action: {
        ...fx.awaitingIncident.action!,
        incident_id: "INC-220400",
        action: "switch_llm_endpoint",
      },
    };
    const list: IncidentSummary[] = [
      {
        incident_id: "INC-110233",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: awaitingA.detected_at,
        resolved_at: "",
        fault_class: "F06",
        fault_name: "retrieval_collapse",
        service: "backend",
        diagnosed_by: "llm_rca",
        outcome: awaitingA.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
      {
        incident_id: "INC-220400",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: "2026-10-16T12:04:00+00:00",
        resolved_at: "",
        fault_class: "F01",
        fault_name: "endpoint_outage",
        service: "backend",
        diagnosed_by: "deterministic",
        outcome: awaitingB.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
    ];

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
        return Promise.resolve({ data: id === "INC-220400" ? awaitingB : awaitingA, error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    // 1. Late approval while operator switched to B and is typing in B's reject box -> toast announces once, B keeps focus & draft.
    let resolveLateA: (v: unknown) => void = () => {};
    POST.mockImplementationOnce(
      () => new Promise((resolve) => { resolveLateA = resolve; }),
    );
    const first = render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector).findByText(/^rollback_config:/);

    const planA = within(inspector).getByLabelText(/Proposed plan/);
    makeScrollable(planA, true);
    fireEvent.scroll(planA);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(within(inspector).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector).getByRole("button", { name: "Confirm approval" }));

    const stream = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
    await user.click(within(stream).getByRole("button", { name: /INC-220400/ }));
    await within(inspector).findByText(/^switch_llm_endpoint:/);
    await user.click(within(inspector).getByRole("button", { name: "Reject" }));
    const draftB = within(inspector).getByLabelText(/Why are you refusing/);
    await user.type(draftB, "keep focus here");
    expect(draftB).toHaveFocus();

    awaitingA = {
      ...awaitingA,
      status: "APPROVED",
      awaiting_approval: false,
      outcome: "approved by the operator; the fix runs as INC-110299",
    };
    await act(async () => {
      resolveLateA({
        data: {
          incident_id: "INC-110299",
          started_at: "2026-10-16T11:05:00+00:00",
          mode: "APPROVAL",
          rca_enabled: true,
          approved_from: "INC-110233",
        },
        error: undefined,
      });
    });

    const toastRegion = await screen.findByRole("region", { name: "Recent notifications" });
    const toastStatus = within(toastRegion).getByRole("status");
    expect(toastStatus).toHaveAttribute("aria-live", "polite");
    expect(toastStatus).toHaveTextContent(/Approval recorded for INC-110233: follow-up run INC-110299 started/);

    // Persistent card has aria-live="off" so AT does not announce the same approval twice, while keeping follow-up link.
    const persistent = within(inspector).getByRole("status", { name: /Decision update for INC-110233/ });
    expect(persistent).toHaveAttribute("aria-live", "off");
    expect(within(persistent).getByRole("link", { name: /Open follow-up run INC-110299/ })).toBeInTheDocument();

    // No focus theft from B's reject input!
    expect(draftB).toHaveValue("keep focus here");
    expect(draftB).toHaveFocus();

    // Dismissing toast leaves persistent card intact
    await user.click(within(toastRegion).getByRole("button", { name: /Dismiss notification for INC-110233/ }));
    expect(screen.queryByRole("region", { name: "Recent notifications" })).not.toBeInTheDocument();
    expect(within(inspector).getByRole("link", { name: /Open follow-up run INC-110299/ })).toBeInTheDocument();

    // 2. Reject toast works on B and omits double announcement
    POST.mockResolvedValueOnce({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    await user.click(within(inspector).getByRole("button", { name: "Reject repair" }));
    const rejToastRegion = await screen.findByRole("region", { name: "Recent notifications" });
    expect(within(rejToastRegion).getByRole("status")).toHaveTextContent(
      /Rejection recorded for INC-220400: proposed repair was not executed and the incident was escalated/,
    );
    expect(
      within(inspector).getByRole("status", { name: /Decision update for INC-220400/ }),
    ).toHaveAttribute("aria-live", "off");
    first.unmount();
  });

  it("isolates a late approval response for A when the operator has switched to B", async () => {
    const user = userEvent.setup();
    let awaitingA: Incident = { ...fx.awaitingIncident, incident_id: "INC-110233" };
    const awaitingB: Incident = {
      ...fx.awaitingIncident,
      incident_id: "INC-220400",
      fault_class: "F01",
      fault_name: "endpoint_outage",
      planned_action: "switch_llm_endpoint",
      action: {
        ...fx.awaitingIncident.action!,
        incident_id: "INC-220400",
        action: "switch_llm_endpoint",
      },
    };
    const summaryList: IncidentSummary[] = [
      {
        incident_id: "INC-110233",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: awaitingA.detected_at,
        resolved_at: "",
        fault_class: "F06",
        fault_name: "retrieval_collapse",
        service: "backend",
        diagnosed_by: "llm_rca",
        outcome: awaitingA.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
      {
        incident_id: "INC-220400",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: "2026-10-16T12:04:00+00:00",
        resolved_at: "",
        fault_class: "F01",
        fault_name: "endpoint_outage",
        service: "backend",
        diagnosed_by: "deterministic",
        outcome: awaitingB.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
    ];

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
      if (path === "/v1/incidents") return Promise.resolve({ data: summaryList, error: undefined });
      if (path === "/v1/incidents/{incident_id}") {
        const id = init?.params?.path?.incident_id;
        if (id === "INC-110233") return Promise.resolve({ data: awaitingA, error: undefined });
        if (id === "INC-220400") return Promise.resolve({ data: awaitingB, error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    let finishLateA: (v: unknown) => void = () => {};
    POST.mockImplementationOnce(
      () => new Promise((resolve) => { finishLateA = resolve; }),
    );

    render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector).findByText(/^rollback_config:/);

    const planA = within(inspector).getByLabelText(/Proposed plan/);
    makeScrollable(planA, true);
    fireEvent.scroll(planA);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(within(inspector).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector).getByRole("button", { name: "Confirm approval" }));

    // While A's approval request is pending, operator switches to B and types a draft for B.
    const stream = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
    await user.click(within(stream).getByRole("button", { name: /INC-220400/ }));
    await within(inspector).findByText(/^switch_llm_endpoint:/);
    await user.click(within(inspector).getByRole("button", { name: "Reject" }));
    await user.type(within(inspector).getByLabelText(/Why are you refusing/), "draft for B");

    // Late response for A resolves.
    awaitingA = {
      ...awaitingA,
      status: "APPROVED",
      awaiting_approval: false,
      outcome: "approved by the operator; the fix runs as INC-110299",
    };
    finishLateA({
      data: {
        incident_id: "INC-110299",
        started_at: "2026-10-16T11:05:00+00:00",
        mode: "APPROVAL",
        rca_enabled: true,
        approved_from: "INC-110233",
      },
      error: undefined,
    });

    const lateBanner = await within(inspector).findByRole("status", {
      name: /Decision update for INC-110233/,
    });
    expect(lateBanner).toHaveTextContent(/Approval recorded for INC-110233/);
    expect(lateBanner).toHaveTextContent(/currently inspecting INC-220400/);
    expect(within(lateBanner).getByRole("link", { name: /Open follow-up run INC-110299/ })).toBeInTheDocument();

    // B's panel and draft remain completely intact.
    expect(within(inspector).getByLabelText(/Why are you refusing/)).toHaveValue("draft for B");
    expect(within(inspector).getByText(/^switch_llm_endpoint:/)).toBeInTheDocument();
  });

  it("preserves uncertain/conflict/error outcomes across unmounts when arriving on B or after switching A -> B -> A, with working GET-only Check status", async () => {
    const user = userEvent.setup();
    const awaitingA: Incident = { ...fx.awaitingIncident, incident_id: "INC-110233" };
    const awaitingB: Incident = {
      ...fx.awaitingIncident,
      incident_id: "INC-220400",
      fault_class: "F01",
      fault_name: "endpoint_outage",
      planned_action: "switch_llm_endpoint",
      action: {
        ...fx.awaitingIncident.action!,
        incident_id: "INC-220400",
        action: "switch_llm_endpoint",
      },
    };
    const summaryList: IncidentSummary[] = [
      {
        incident_id: "INC-110233",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: awaitingA.detected_at,
        resolved_at: "",
        fault_class: "F06",
        fault_name: "retrieval_collapse",
        service: "backend",
        diagnosed_by: "llm_rca",
        outcome: awaitingA.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
      {
        incident_id: "INC-220400",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: "2026-10-16T12:04:00+00:00",
        resolved_at: "",
        fault_class: "F01",
        fault_name: "endpoint_outage",
        service: "backend",
        diagnosed_by: "deterministic",
        outcome: awaitingB.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
    ];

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
      if (path === "/v1/incidents") return Promise.resolve({ data: summaryList, error: undefined });
      if (path === "/v1/incidents/{incident_id}") {
        const id = init?.params?.path?.incident_id;
        if (id === "INC-110233") return Promise.resolve({ data: awaitingA, error: undefined });
        if (id === "INC-220400") return Promise.resolve({ data: awaitingB, error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    // Timing 1: response for A fails while operator is on B -> B's draft & focus stay intact, and returning B -> A keeps warning + Check status
    let rejectLateA: (err: Error) => void = () => {};
    POST.mockImplementationOnce(
      () => new Promise((_, reject) => { rejectLateA = reject; }),
    );

    const { unmount } = render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector).findByText(/^rollback_config:/);

    const planA = within(inspector).getByLabelText(/Proposed plan/);
    makeScrollable(planA, true);
    fireEvent.scroll(planA);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(within(inspector).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector).getByRole("button", { name: "Confirm approval" }));

    const stream = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
    await user.click(within(stream).getByRole("button", { name: /INC-220400/ }));
    await within(inspector).findByText(/^switch_llm_endpoint:/);
    await user.click(within(inspector).getByRole("button", { name: "Reject" }));
    const draftB = within(inspector).getByLabelText(/Why are you refusing/);
    await user.type(draftB, "keep B draft");
    expect(draftB).toHaveFocus();

    // Network reset arrives while viewing B; reconciliation GET sees A still awaiting
    await act(async () => {
      rejectLateA(new TypeError("network reset"));
    });
    const alertOnB = await within(inspector).findByRole("alert", {
      name: /Decision update for INC-110233/,
    });
    expect(alertOnB).toHaveTextContent(/still awaiting approval/);
    expect(within(alertOnB).getByRole("button", { name: "Check status for INC-110233" })).toBeInTheDocument();
    expect(draftB).toHaveValue("keep B draft");
    expect(draftB).toHaveFocus();

    // Return B -> A: A's ApprovalPanel remounts AND A's saved warning + working read-only Check status stays visible
    await user.click(within(stream).getByRole("button", { name: /INC-110233/ }));
    await within(inspector).findByText(/^rollback_config:/);
    const alertOnReturn = within(inspector).getByRole("alert", {
      name: /Decision update for INC-110233/,
    });
    const checkBtn = within(alertOnReturn).getByRole("button", {
      name: "Check status for INC-110233",
    });
    const postCallsBeforeCheck = POST.mock.calls.length;
    await user.click(checkBtn);
    await waitFor(() =>
      expect(within(inspector).getByRole("alert", { name: /Decision update for INC-110233/ })).toHaveTextContent(
        /Read-only check confirms INC-110233 is still awaiting approval/,
      ),
    );
    expect(POST).toHaveBeenCalledTimes(postCallsBeforeCheck);
    unmount();

    // Timing 2: A -> B -> A before POST settles with HTTP error -> warning + GET-only Check status appears back on A
    POST.mockReset();
    let resolveReturnedA: (v: unknown) => void = () => {};
    POST.mockImplementationOnce(
      () => new Promise((resolve) => { resolveReturnedA = resolve; }),
    );
    render(<OperationsPage />);
    const inspector2 = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector2).findByText(/^rollback_config:/);

    const planA2 = within(inspector2).getByLabelText(/Proposed plan/);
    makeScrollable(planA2, true);
    fireEvent.scroll(planA2);
    await waitFor(() =>
      expect(within(inspector2).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(within(inspector2).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector2).getByRole("button", { name: "Confirm approval" }));

    const stream2 = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
    await user.click(within(stream2).getByRole("button", { name: /INC-220400/ }));
    await within(inspector2).findByText(/^switch_llm_endpoint:/);
    await user.click(within(stream2).getByRole("button", { name: /INC-110233/ }));
    await within(inspector2).findByText(/^rollback_config:/);

    await act(async () => {
      resolveReturnedA({
        data: undefined,
        error: { detail: "gate check temporarily blocked" },
        response: new Response(null, { status: 500 }),
      });
    });

    const returnedAlert = await within(inspector2).findByRole("alert", {
      name: /Decision update for INC-110233/,
    });
    expect(returnedAlert).toHaveTextContent(/gate check temporarily blocked/);
    const checkReturnedBtn = within(returnedAlert).getByRole("button", {
      name: "Check status for INC-110233",
    });
    await user.click(checkReturnedBtn);
    expect(POST).toHaveBeenCalledTimes(1);
    expect(
      await within(inspector2).findByText(/Read-only check confirms INC-110233 is still awaiting approval/),
    ).toBeInTheDocument();
  });

  it("reconciles lost responses with a read-only GET without replaying POST, and distinguishes 409 causes", async () => {
    const user = userEvent.setup();
    const onDecided = vi.fn();

    // 1) Lost response where server actually recorded APPROVED -> GET shows status without replaying POST.
    POST.mockRejectedValueOnce(new TypeError("network reset"));
    GET.mockResolvedValueOnce({
      data: {
        ...fx.awaitingIncident,
        status: "APPROVED",
        awaiting_approval: false,
        outcome: "approved by the operator; the fix runs as INC-110250",
      },
      error: undefined,
    });
    const { unmount } = render(
      <ApprovalPanel incident={fx.awaitingIncident} onDecided={onDecided} />,
    );
    const plan = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan, true);
    fireEvent.scroll(plan);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));

    expect(POST).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("status", { name: /Decision update for INC-110233/ })).toHaveTextContent(
      /INC-110233 status is Approved/,
    );
    expect(screen.getByRole("link", { name: /Open follow-up run INC-110250/ })).toHaveAttribute(
      "href",
      "/?incident=INC-110250",
    );
    expect(POST).toHaveBeenCalledTimes(1);
    expect(onDecided).toHaveBeenCalledTimes(1);
    unmount();

    // 2) Lost response while still awaiting -> offers Check status, which calls GET only.
    POST.mockReset().mockRejectedValueOnce(new TypeError("network reset"));
    GET.mockReset().mockResolvedValueOnce({ data: fx.awaitingIncident, error: undefined });
    const onDecided2 = vi.fn();
    const first = render(
      <ApprovalPanel incident={fx.awaitingIncident} onDecided={onDecided2} />,
    );
    const plan2 = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan2, true);
    fireEvent.scroll(plan2);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/still awaiting approval/);
    expect(POST).toHaveBeenCalledTimes(1);
    expect(GET).toHaveBeenCalledTimes(1);

    GET.mockResolvedValueOnce({ data: fx.awaitingIncident, error: undefined });
    await user.click(screen.getByRole("button", { name: "Check status" }));
    expect(GET).toHaveBeenCalledTimes(2);
    expect(POST).toHaveBeenCalledTimes(1);
    first.unmount();

    // 3) 409 busy loop vs 409 already decided.
    POST.mockResolvedValueOnce({
      data: undefined,
      error: { detail: "a loop run is already in flight (INC-110200)" },
      response: new Response(null, { status: 409 }),
    });
    GET.mockResolvedValueOnce({ data: fx.awaitingIncident, error: undefined });
    const busyView = render(
      <ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />,
    );
    const plan3 = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan3, true);
    fireEvent.scroll(plan3);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /another loop run is already in flight/,
    );
    expect(screen.getByRole("button", { name: "Check status" })).toBeInTheDocument();
    busyView.unmount();

    POST.mockResolvedValueOnce({
      data: undefined,
      error: { detail: "INC-110233 is not awaiting approval" },
      response: new Response(null, { status: 409 }),
    });
    GET.mockResolvedValueOnce({
      data: {
        ...fx.awaitingIncident,
        status: "ESCALATED",
        awaiting_approval: false,
        outcome: "not executed; the operator refused the plan",
      },
      error: undefined,
    });
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    const plan4 = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan4, true);
    fireEvent.scroll(plan4);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));
    expect(await screen.findByRole("status", { name: /Decision update for INC-110233/ })).toHaveTextContent(
      /INC-110233 status is Escalated/,
    );
  });

  it("uses HTTP status for reject success: fails on empty-body 500, reconciles empty-body 409, and confirms 204", async () => {
    const user = userEvent.setup();
    const onDecided = vi.fn();
    const onOutcome = vi.fn();

    // Empty-body 500 must NOT emit rejection-success notice or call onDecided
    POST.mockResolvedValueOnce({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 500 }),
    });
    const first = render(
      <ApprovalPanel
        incident={fx.awaitingIncident}
        onDecided={onDecided}
        onOutcome={onOutcome}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Reject" }));
    await user.type(screen.getByLabelText(/Why are you refusing/), "server error test");
    await user.click(screen.getByRole("button", { name: "Reject repair" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/refused the rejection.*HTTP 500/);
    expect(onDecided).not.toHaveBeenCalled();
    expect(onOutcome).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "rejected" }), expect.anything());
    expect(screen.getByLabelText(/Why are you refusing/)).toHaveValue("server error test");

    // Empty-body 409 reconciles via read-only GET rather than claiming rejection
    POST.mockResolvedValueOnce({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 409 }),
    });
    GET.mockResolvedValueOnce({ data: fx.awaitingIncident, error: undefined });
    await user.click(screen.getByRole("button", { name: "Reject repair" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/still awaiting approval/);
    expect(onDecided).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Check status" })).toBeInTheDocument();
    first.unmount();

    // True 204 No Content succeeds cleanly
    POST.mockResolvedValueOnce({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    render(
      <ApprovalPanel
        incident={fx.awaitingIncident}
        onDecided={onDecided}
        onOutcome={onOutcome}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Reject" }));
    await user.type(screen.getByLabelText(/Why are you refusing/), "confirmed 204 refusal");
    await user.click(screen.getByRole("button", { name: "Reject repair" }));
    await waitFor(() =>
      expect(onOutcome).toHaveBeenCalledWith(
        { incidentId: "INC-110233", kind: "rejected" },
        expect.anything(),
      ),
    );
    expect(onDecided).toHaveBeenCalledTimes(1);
  });

  it("treats AWAITING_APPROVAL with awaiting_approval=false as an unavailable plan in both ApprovalPanel and dashboard checkOutcomeStatus", async () => {
    const user = userEvent.setup();
    const missingPlanIncident: Incident = {
      ...fx.awaitingIncident,
      status: "AWAITING_APPROVAL",
      awaiting_approval: false,
    };

    // 1. Entry point A: ApprovalPanel.reconcileStatus (after lost POST response)
    POST.mockRejectedValueOnce(new TypeError("network reset"));
    GET.mockResolvedValueOnce({ data: missingPlanIncident, error: undefined });
    const panelOutcomes: unknown[] = [];
    const onDecided = vi.fn();
    const panelView = render(
      <ApprovalPanel
        incident={fx.awaitingIncident}
        onDecided={onDecided}
        onOutcome={(o) => panelOutcomes.push(o)}
      />,
    );
    const plan = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan, true);
    fireEvent.scroll(plan);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/still recorded as awaiting approval/i);
    expect(alert).toHaveTextContent(/executable plan is unavailable/i);
    expect(alert).toHaveTextContent(/control-plane/i);
    expect(screen.getByRole("button", { name: "Check status" })).toBeInTheDocument();
    expect(screen.queryByText(/Recorded decision status/)).not.toBeInTheDocument();
    expect(panelOutcomes).toEqual([
      {
        incidentId: "INC-110233",
        kind: "uncertain",
        attempted: "approve",
        detail: expect.stringMatching(/executable plan is unavailable/i),
        awaitingStill: false,
        readStartedAt: expect.any(Number),
      },
    ]);
    expect(panelOutcomes).not.toContainEqual(expect.objectContaining({ kind: "reconciled" }));
    expect(screen.getByRole("button", { name: "Approve repair" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Reject" }));
    expect(onDecided).not.toHaveBeenCalled();
    expect(POST).toHaveBeenCalledTimes(1);

    // A later authoritative read confirming awaiting_approval=true resumes the gated workflow.
    GET.mockResolvedValueOnce({ data: fx.awaitingIncident, error: undefined });
    await user.click(screen.getByRole("button", { name: "Check status" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    expect(screen.getByRole("button", { name: "Reject" })).toBeEnabled();
    panelView.unmount();

    // 2. Entry point B: Dashboard checkOutcomeStatus (after panel unmounts on switch)
    const awaitingA: Incident = { ...fx.awaitingIncident, incident_id: "INC-110233" };
    const awaitingB: Incident = {
      ...fx.awaitingIncident,
      incident_id: "INC-220400",
      fault_class: "F01",
      fault_name: "endpoint_outage",
      planned_action: "switch_llm_endpoint",
      action: {
        ...fx.awaitingIncident.action!,
        incident_id: "INC-220400",
        action: "switch_llm_endpoint",
      },
    };
    const rows: IncidentSummary[] = [
      {
        incident_id: "INC-110233",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: awaitingA.detected_at,
        resolved_at: "",
        fault_class: "F06",
        fault_name: "retrieval_collapse",
        service: "backend",
        diagnosed_by: "llm_rca",
        outcome: awaitingA.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
      {
        incident_id: "INC-220400",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: "2026-10-16T12:04:00+00:00",
        resolved_at: "",
        fault_class: "F01",
        fault_name: "endpoint_outage",
        service: "backend",
        diagnosed_by: "deterministic",
        outcome: awaitingB.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
    ];
    let checkPhase: "still" | "missing" | "confirmed" = "still";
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
      if (path === "/v1/incidents") return Promise.resolve({ data: rows, error: undefined });
      if (path === "/v1/incidents/{incident_id}") {
        const id = init?.params?.path?.incident_id;
        if (id === "INC-220400") return Promise.resolve({ data: awaitingB, error: undefined });
        if (checkPhase === "missing") return Promise.resolve({ data: missingPlanIncident, error: undefined });
        if (checkPhase === "confirmed") {
          return Promise.resolve({
            data: {
              ...awaitingA,
              status: "APPROVED",
              awaiting_approval: false,
              outcome: "approved by the operator; the fix runs as INC-110299",
            },
            error: undefined,
          });
        }
        return Promise.resolve({ data: awaitingA, error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    let rejectPost: (err: Error) => void = () => {};
    POST.mockReset().mockImplementationOnce(
      () => new Promise((_, reject) => { rejectPost = reject; }),
    );
    render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector).findByText(/^rollback_config:/);
    const dashPlan = within(inspector).getByLabelText(/Proposed plan/);
    makeScrollable(dashPlan, true);
    fireEvent.scroll(dashPlan);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(within(inspector).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector).getByRole("button", { name: "Confirm approval" }));

    const stream = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
    await user.click(within(stream).getByRole("button", { name: /INC-220400/ }));
    await within(inspector).findByText(/^switch_llm_endpoint:/);

    await act(async () => {
      rejectPost(new TypeError("network reset"));
    });

    const dashAlert = await within(inspector).findByRole("alert", {
      name: /Decision update for INC-110233/,
    });
    checkPhase = "missing";
    await user.click(within(dashAlert).getByRole("button", { name: "Check status for INC-110233" }));

    await waitFor(() => {
      const updated = within(inspector).getByRole("alert", {
        name: /Decision update for INC-110233/,
      });
      expect(updated).toHaveTextContent(/still recorded as awaiting approval/i);
      expect(updated).toHaveTextContent(/executable plan is unavailable/i);
      expect(within(updated).getByRole("button", { name: "Check status for INC-110233" })).toBeInTheDocument();
    });
    expect(within(inspector).queryByText(/Recorded decision status for INC-110233/)).not.toBeInTheDocument();

    // Genuine confirmation later still succeeds normally
    checkPhase = "confirmed";
    await user.click(within(inspector).getByRole("button", { name: "Check status for INC-110233" }));
    expect(
      await within(inspector).findByRole("status", { name: /Decision update for INC-110233/ }),
    ).toHaveTextContent(/INC-110233 status is Approved/);
    expect(within(inspector).getByRole("link", { name: /Open follow-up run INC-110299/ })).toBeInTheDocument();
  });

  it("does not let a pending status check overwrite a newer confirmed decision or restore Check status", async () => {
    const user = userEvent.setup();
    let awaitingA: Incident = { ...fx.awaitingIncident, incident_id: "INC-110233" };
    const awaitingB: Incident = {
      ...fx.awaitingIncident,
      incident_id: "INC-220400",
      fault_class: "F01",
      fault_name: "endpoint_outage",
      planned_action: "switch_llm_endpoint",
      action: {
        ...fx.awaitingIncident.action!,
        incident_id: "INC-220400",
        action: "switch_llm_endpoint",
      },
    };
    const rows: IncidentSummary[] = [
      {
        incident_id: "INC-110233",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: awaitingA.detected_at,
        resolved_at: "",
        fault_class: "F06",
        fault_name: "retrieval_collapse",
        service: "backend",
        diagnosed_by: "llm_rca",
        outcome: awaitingA.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
      {
        incident_id: "INC-220400",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: "2026-10-16T12:04:00+00:00",
        resolved_at: "",
        fault_class: "F01",
        fault_name: "endpoint_outage",
        service: "backend",
        diagnosed_by: "deterministic",
        outcome: awaitingB.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
    ];

    type GetDeferred = {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
    };
    let checkDeferred: GetDeferred | null = null;
    let trapNextStatusCheck = false;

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
      if (path === "/v1/incidents") return Promise.resolve({ data: rows, error: undefined });
      if (path === "/v1/incidents/{incident_id}") {
        const id = init?.params?.path?.incident_id;
        if (id === "INC-110233" && trapNextStatusCheck) {
          trapNextStatusCheck = false;
          return new Promise((resolve, reject) => {
            checkDeferred = { resolve, reject };
          });
        }
        return Promise.resolve({ data: id === "INC-220400" ? awaitingB : awaitingA, error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    // Establish initial uncertain warning on A via A -> B -> return to A
    let rejectFirstA: (e: Error) => void = () => {};
    POST.mockImplementationOnce(
      () => new Promise((_, reject) => { rejectFirstA = reject; }),
    );
    const first = render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector).findByText(/^rollback_config:/);

    const planA = within(inspector).getByLabelText(/Proposed plan/);
    makeScrollable(planA, true);
    fireEvent.scroll(planA);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(within(inspector).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector).getByRole("button", { name: "Confirm approval" }));

    const stream = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
    await user.click(within(stream).getByRole("button", { name: /INC-220400/ }));
    await within(inspector).findByText(/^switch_llm_endpoint:/);
    await act(async () => {
      rejectFirstA(new TypeError("network reset"));
    });
    expect(
      await within(inspector).findByRole("alert", { name: /Decision update for INC-110233/ }),
    ).toBeInTheDocument();

    // Return to A: both warning (with Check status) and remounted ApprovalPanel are present.
    await user.click(within(stream).getByRole("button", { name: /INC-110233/ }));
    await within(inspector).findByText(/^rollback_config:/);
    trapNextStatusCheck = true;
    await user.click(within(inspector).getByRole("button", { name: "Check status for INC-110233" }));

    // While status-check GET is pending, approve A from the remounted ApprovalPanel.
    awaitingA = {
      ...awaitingA,
      status: "APPROVED",
      awaiting_approval: false,
      outcome: "approved by the operator; the fix runs as INC-110299",
    };
    POST.mockResolvedValueOnce({
      data: {
        incident_id: "INC-110299",
        started_at: "2026-10-16T11:08:00+00:00",
        mode: "APPROVAL",
        rca_enabled: true,
        approved_from: "INC-110233",
      },
      error: undefined,
    });
    const planReturn = within(inspector).getByLabelText(/Proposed plan/);
    makeScrollable(planReturn, true);
    fireEvent.scroll(planReturn);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(within(inspector).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector).getByRole("button", { name: "Confirm approval" }));

    const confirmedCard = await within(inspector).findByRole("status", {
      name: /Decision update for INC-110233/,
    });
    expect(within(confirmedCard).getByRole("link", { name: /Open follow-up run INC-110299/ })).toBeInTheDocument();

    // Now the older status-check GET fails -> must NOT overwrite confirmation or restore Check status
    await act(async () => {
      checkDeferred?.reject(new TypeError("late status check failed"));
    });
    const preserved = within(inspector).getByRole("status", {
      name: /Decision update for INC-110233/,
    });
    expect(preserved).toHaveTextContent(/Approval recorded for INC-110233/);
    expect(within(preserved).getByRole("link", { name: /Open follow-up run INC-110299/ })).toBeInTheDocument();
    expect(within(inspector).queryByRole("button", { name: "Check status for INC-110233" })).not.toBeInTheDocument();
    expect(within(inspector).queryByText(/Cannot reach the Kavach control plane to confirm/)).not.toBeInTheDocument();

    // Also test stale awaiting resolution after confirmation (still keeps confirmation & leaves B untouched)
    first.unmount();
    awaitingA = { ...fx.awaitingIncident, incident_id: "INC-110233" };
    let rejectFirstA2: (e: Error) => void = () => {};
    POST.mockReset().mockImplementationOnce(
      () => new Promise((_, reject) => { rejectFirstA2 = reject; }),
    );
    checkDeferred = null;
    trapNextStatusCheck = false;
    render(<OperationsPage />);
    const inspector2 = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector2).findByText(/^rollback_config:/);
    const p1 = within(inspector2).getByLabelText(/Proposed plan/);
    makeScrollable(p1, true);
    fireEvent.scroll(p1);
    await waitFor(() =>
      expect(within(inspector2).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(within(inspector2).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector2).getByRole("button", { name: "Confirm approval" }));

    const stream2 = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
    await user.click(within(stream2).getByRole("button", { name: /INC-220400/ }));
    await within(inspector2).findByText(/^switch_llm_endpoint:/);
    await act(async () => {
      rejectFirstA2(new TypeError("network reset"));
    });
    await within(inspector2).findByRole("alert", { name: /Decision update for INC-110233/ });

    await user.click(within(stream2).getByRole("button", { name: /INC-110233/ }));
    await within(inspector2).findByText(/^rollback_config:/);
    trapNextStatusCheck = true;
    await user.click(within(inspector2).getByRole("button", { name: "Check status for INC-110233" }));

    awaitingA = {
      ...awaitingA,
      status: "APPROVED",
      awaiting_approval: false,
      outcome: "approved by the operator; the fix runs as INC-110300",
    };
    POST.mockResolvedValueOnce({
      data: {
        incident_id: "INC-110300",
        started_at: "2026-10-16T11:09:00+00:00",
        mode: "APPROVAL",
        rca_enabled: true,
        approved_from: "INC-110233",
      },
      error: undefined,
    });
    const p2 = within(inspector2).getByLabelText(/Proposed plan/);
    makeScrollable(p2, true);
    fireEvent.scroll(p2);
    await waitFor(() =>
      expect(within(inspector2).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(within(inspector2).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector2).getByRole("button", { name: "Confirm approval" }));
    await within(inspector2).findByRole("link", { name: /Open follow-up run INC-110300/ });

    // Stale awaiting resolution after confirmation -> ignored cleanly
    await act(async () => {
      checkDeferred?.resolve({ data: fx.awaitingIncident, error: undefined });
    });
    expect(within(inspector2).getByRole("link", { name: /Open follow-up run INC-110300/ })).toBeInTheDocument();
    expect(within(inspector2).queryByRole("button", { name: "Check status for INC-110233" })).not.toBeInTheDocument();
  });

  it("handles busy 409 -> missing plan without overwriting GET, disables POSTs until plan returns, and handles busy 409 -> unreadable GET", async () => {
    const user = userEvent.setup();
    const missingPlanIncident: Incident = {
      ...fx.awaitingIncident,
      status: "AWAITING_APPROVAL",
      awaiting_approval: false,
    };
    const outcomes: unknown[] = [];
    const onDecided = vi.fn();

    // 1) Busy 409 followed by GET returning missing plan (awaiting_approval=false)
    POST.mockResolvedValueOnce({
      data: undefined,
      error: { detail: "a loop run is already in flight (INC-110200)" },
      response: new Response(null, { status: 409 }),
    });
    GET.mockResolvedValueOnce({ data: missingPlanIncident, error: undefined });

    const first = render(
      <ApprovalPanel
        incident={fx.awaitingIncident}
        onDecided={onDecided}
        onOutcome={(o) => outcomes.push(o)}
      />,
    );
    const plan = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan, true);
    fireEvent.scroll(plan);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/executable plan is unavailable/i);
    expect(alert).not.toHaveTextContent(/Wait for it to finish/i);
    expect(outcomes).toEqual([
      {
        incidentId: "INC-110233",
        kind: "uncertain",
        attempted: "approve",
        detail: expect.stringMatching(/executable plan is unavailable/i),
        awaitingStill: false,
        readStartedAt: expect.any(Number),
      },
    ]);
    expect(screen.getByRole("button", { name: "Approve repair" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Reject" }));
    expect(POST).toHaveBeenCalledTimes(1);

    // Authoritative GET confirming awaiting_approval=true re-enables both approve and reject, and approval completes
    GET.mockResolvedValueOnce({ data: fx.awaitingIncident, error: undefined });
    POST.mockResolvedValueOnce({
      data: {
        incident_id: "INC-110288",
        started_at: "2026-10-16T11:10:00+00:00",
        mode: "APPROVAL",
        rca_enabled: true,
        approved_from: "INC-110233",
      },
      error: undefined,
    });
    await user.click(screen.getByRole("button", { name: "Check status" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    expect(screen.getByRole("button", { name: "Reject" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));
    await waitFor(() => expect(POST).toHaveBeenCalledTimes(2));
    expect(onDecided).toHaveBeenCalledTimes(1);
    first.unmount();

    // 2) Busy 409 followed by unreadable GET retains earlier conflict without claiming awaitingStill: true
    const unreachableOutcomes: unknown[] = [];
    POST.mockResolvedValueOnce({
      data: undefined,
      error: { detail: "a loop run is already in flight (INC-110200)" },
      response: new Response(null, { status: 409 }),
    });
    GET.mockRejectedValueOnce(new TypeError("network down"));

    render(
      <ApprovalPanel
        incident={fx.awaitingIncident}
        onDecided={() => {}}
        onOutcome={(o) => unreachableOutcomes.push(o)}
      />,
    );
    const plan2 = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan2, true);
    fireEvent.scroll(plan2);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));

    const unreachableAlert = await screen.findByRole("alert");
    expect(unreachableAlert).toHaveTextContent(/already in flight/i);
    expect(unreachableAlert).toHaveTextContent(/Cannot reach the Kavach control plane/i);
    expect(unreachableOutcomes).toEqual([
      {
        incidentId: "INC-110233",
        kind: "conflict",
        attempted: "approve",
        detail: expect.stringMatching(/already in flight/i),
        awaitingStill: null,
        readStartedAt: expect.any(Number),
      },
    ]);
  });

  it("does not let a pending ApprovalPanel Check status GET restore warnings, Check status, or overwrite confirmed feedback", async () => {
    const user = userEvent.setup();
    type Deferred = { resolve: (v: unknown) => void; reject: (e: Error) => void };
    let delayedCheck: Deferred | null = null;

    // Standalone ApprovalPanel (approve path): Check status GET starts pending -> POST /approve succeeds -> late GET resolves stale AWAITING_APPROVAL
    POST.mockRejectedValueOnce(new TypeError("network reset"));
    GET.mockResolvedValueOnce({ data: fx.awaitingIncident, error: undefined });
    const standalone = render(
      <ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />,
    );
    const plan = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan, true);
    fireEvent.scroll(plan);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/still awaiting approval/);

    GET.mockImplementationOnce(
      () => new Promise((resolve, reject) => { delayedCheck = { resolve, reject }; }),
    );
    await user.click(screen.getByRole("button", { name: "Check status" }));

    POST.mockResolvedValueOnce({
      data: {
        incident_id: "INC-110301",
        started_at: "2026-10-16T11:11:00+00:00",
        mode: "APPROVAL",
        rca_enabled: true,
        approved_from: "INC-110233",
      },
      error: undefined,
    });
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));
    expect(
      await screen.findByRole("status", { name: /Decision update for INC-110233/ }),
    ).toHaveTextContent(/Approval recorded for INC-110233/);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check status" })).not.toBeInTheDocument();

    // Late Check status resolution must NOT restore warning, Check status, or overwrite Approval recorded
    await act(async () => {
      delayedCheck?.resolve({ data: fx.awaitingIncident, error: undefined });
    });
    expect(
      screen.getByRole("status", { name: /Decision update for INC-110233/ }),
    ).toHaveTextContent(/Approval recorded for INC-110233/);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check status" })).not.toBeInTheDocument();
    standalone.unmount();

    // Standalone ApprovalPanel (reject path): Check status GET starts pending -> POST /reject 204 succeeds -> late GET rejects
    POST.mockRejectedValueOnce(new TypeError("network reset"));
    GET.mockResolvedValueOnce({ data: fx.awaitingIncident, error: undefined });
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Reject" }));
    await user.type(screen.getByLabelText(/Why are you refusing/), "stale read reject guard");
    await user.click(screen.getByRole("button", { name: "Reject repair" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/still awaiting approval/);

    delayedCheck = null;
    GET.mockImplementationOnce(
      () => new Promise((resolve, reject) => { delayedCheck = { resolve, reject }; }),
    );
    await user.click(screen.getByRole("button", { name: "Check status" }));

    POST.mockResolvedValueOnce({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    await user.click(screen.getByRole("button", { name: "Reject repair" }));
    expect(
      await screen.findByRole("status", { name: /Decision update for INC-110233/ }),
    ).toHaveTextContent(/Refusal recorded for INC-110233/);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await act(async () => {
      delayedCheck?.reject(new TypeError("late reject check error"));
    });
    expect(
      screen.getByRole("status", { name: /Decision update for INC-110233/ }),
    ).toHaveTextContent(/Refusal recorded for INC-110233/);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check status" })).not.toBeInTheDocument();
  });

  it("keeps missing-plan block across notice dismissal and failed dashboard recheck until fresh read confirms plan available", async () => {
    const user = userEvent.setup();
    const awaitingA: Incident = { ...fx.awaitingIncident, incident_id: "INC-110233" };
    const awaitingB: Incident = {
      ...fx.awaitingIncident,
      incident_id: "INC-220400",
      fault_class: "F01",
      fault_name: "endpoint_outage",
      planned_action: "switch_llm_endpoint",
      action: {
        ...fx.awaitingIncident.action!,
        incident_id: "INC-220400",
        action: "switch_llm_endpoint",
      },
    };
    const missingPlanA: Incident = {
      ...awaitingA,
      status: "AWAITING_APPROVAL",
      awaiting_approval: false,
    };
    const rows: IncidentSummary[] = [
      {
        incident_id: "INC-110233",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: awaitingA.detected_at,
        resolved_at: "",
        fault_class: "F06",
        fault_name: "retrieval_collapse",
        service: "backend",
        diagnosed_by: "llm_rca",
        outcome: awaitingA.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
      {
        incident_id: "INC-220400",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: "2026-10-16T12:04:00+00:00",
        resolved_at: "",
        fault_class: "F01",
        fault_name: "endpoint_outage",
        service: "backend",
        diagnosed_by: "deterministic",
        outcome: awaitingB.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
    ];

    let checkMode: "still" | "missing" | "fail" | "available" = "still";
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
      if (path === "/v1/incidents") return Promise.resolve({ data: rows, error: undefined });
      if (path === "/v1/incidents/{incident_id}") {
        const id = init?.params?.path?.incident_id;
        if (id === "INC-220400") return Promise.resolve({ data: awaitingB, error: undefined });
        if (checkMode === "missing") return Promise.resolve({ data: missingPlanA, error: undefined });
        if (checkMode === "fail") return Promise.reject(new TypeError("unreachable check"));
        return Promise.resolve({ data: awaitingA, error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    let rejectPost: (err: Error) => void = () => {};
    POST.mockReset().mockImplementationOnce(
      () => new Promise((_, reject) => { rejectPost = reject; }),
    );
    render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector).findByText(/^rollback_config:/);
    const planA = within(inspector).getByLabelText(/Proposed plan/);
    makeScrollable(planA, true);
    fireEvent.scroll(planA);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(within(inspector).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector).getByRole("button", { name: "Confirm approval" }));

    const stream = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
    await user.click(within(stream).getByRole("button", { name: /INC-220400/ }));
    await within(inspector).findByText(/^switch_llm_endpoint:/);
    await act(async () => {
      rejectPost(new TypeError("network reset"));
    });

    const notice = await within(inspector).findByRole("alert", {
      name: /Decision update for INC-110233/,
    });
    checkMode = "missing";
    await user.click(within(notice).getByRole("button", { name: "Check status for INC-110233" }));
    await waitFor(() =>
      expect(
        within(inspector).getByRole("alert", { name: /Decision update for INC-110233/ }),
      ).toHaveTextContent(/executable plan is unavailable/i),
    );

    // A failed dashboard recheck (awaitingStill: null) must NOT clear the missing-plan block.
    checkMode = "fail";
    await user.click(within(inspector).getByRole("button", { name: "Check status for INC-110233" }));
    await waitFor(() =>
      expect(
        within(inspector).getByRole("alert", { name: /Decision update for INC-110233/ }),
      ).toHaveTextContent(/Cannot reach the Kavach control plane/i),
    );

    // Dismissing the dashboard notice and returning to A (where panel still mounts from awaiting_approval=true)
    // must STILL keep approve & reject blocked while retaining a working Check status button inside ApprovalPanel.
    await user.click(within(inspector).getByRole("button", { name: "Dismiss update for INC-110233" }));
    checkMode = "still";
    await user.click(within(stream).getByRole("button", { name: /INC-110233/ }));
    await within(inspector).findByText(/^rollback_config:/);

    const approveBtn = within(inspector).getByRole("button", { name: "Approve repair" });
    const rejectBtn = within(inspector).getByRole("button", { name: "Reject" });
    expect(approveBtn).toBeDisabled();
    expect(rejectBtn).toBeDisabled();
    await user.click(approveBtn);
    await user.click(rejectBtn);
    expect(POST).toHaveBeenCalledTimes(1);

    // Fresh status check confirming awaiting_approval=true clears the block and resumes the normal gated workflow.
    checkMode = "available";
    await user.click(within(inspector).getByRole("button", { name: "Check status" }));
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Reject" })).toBeEnabled(),
    );
    const planReturn = within(inspector).getByLabelText(/Proposed plan/);
    makeScrollable(planReturn, true);
    fireEvent.scroll(planReturn);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
  });

  it("drops a slow dashboard status reply older than a newer panel check, so it cannot re-lock the panel", async () => {
    const user = userEvent.setup();
    const awaitingA: Incident = { ...fx.awaitingIncident, incident_id: "INC-110233" };
    const missingPlanA: Incident = { ...awaitingA, awaiting_approval: false };
    const awaitingB: Incident = {
      ...fx.awaitingIncident,
      incident_id: "INC-220400",
      planned_action: "switch_llm_endpoint",
      action: { ...fx.awaitingIncident.action!, incident_id: "INC-220400", action: "switch_llm_endpoint" },
    };
    const rows: IncidentSummary[] = [
      {
        incident_id: "INC-110233",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: awaitingA.detected_at,
        resolved_at: "",
        fault_class: "F06",
        fault_name: "retrieval_collapse",
        service: "backend",
        diagnosed_by: "llm_rca",
        outcome: awaitingA.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
      {
        incident_id: "INC-220400",
        project: "simple-rag",
        status: "AWAITING_APPROVAL",
        detected_at: "2026-10-16T12:04:00+00:00",
        resolved_at: "",
        fault_class: "F01",
        fault_name: "endpoint_outage",
        service: "backend",
        diagnosed_by: "deterministic",
        outcome: awaitingB.outcome,
        app_id: "default",
        resolution_status: "",
        applied_fix: "",
      },
    ];

    let checkMode: "available" | "missing" | "slow-missing" = "available";
    let releaseSlow: () => void = () => {};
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
      if (path === "/v1/incidents") return Promise.resolve({ data: rows, error: undefined });
      if (path === "/v1/incidents/{incident_id}") {
        if (init?.params?.path?.incident_id === "INC-220400") {
          return Promise.resolve({ data: awaitingB, error: undefined });
        }
        if (checkMode === "missing") return Promise.resolve({ data: missingPlanA, error: undefined });
        if (checkMode === "slow-missing") {
          checkMode = "available"; // only the one dashboard read is slow
          return new Promise((resolve) => {
            releaseSlow = () => resolve({ data: missingPlanA, error: undefined });
          });
        }
        return Promise.resolve({ data: awaitingA, error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });
    // The approval's response is lost, so the dashboard holds an "uncertain"
    // notice with its own Check status button.
    POST.mockReset().mockRejectedValueOnce(new TypeError("network reset"));

    render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector).findByText(/^rollback_config:/);
    const plan = within(inspector).getByLabelText(/Proposed plan/);
    makeScrollable(plan, true);
    fireEvent.scroll(plan);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    checkMode = "missing";
    await user.click(within(inspector).getByRole("button", { name: "Approve repair" }));
    await user.click(within(inspector).getByRole("button", { name: "Confirm approval" }));
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Reject" })).toBeDisabled(),
    );
    // Away and back: the panel remounts and the dashboard now shows its own
    // notice for A beside it, so both checks are on screen at once.
    const stream = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
    await user.click(within(stream).getByRole("button", { name: /INC-220400/ }));
    await within(inspector).findByText(/^switch_llm_endpoint:/);
    checkMode = "available"; // the row reads awaiting again, so the panel mounts
    await user.click(within(stream).getByRole("button", { name: /INC-110233/ }));
    await within(inspector).findByText(/^rollback_config:/);
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Reject" })).toBeDisabled(),
    );

    // The dashboard's check starts first and stalls...
    checkMode = "slow-missing";
    await user.click(
      await within(inspector).findByRole("button", { name: "Check status for INC-110233" }),
    );
    // ...then the panel's own check starts later and confirms the plan is back.
    checkMode = "available";
    await user.click(within(inspector).getByRole("button", { name: "Check status" }));
    await waitFor(() =>
      expect(within(inspector).getByRole("button", { name: "Reject" })).toBeEnabled(),
    );

    // The stale dashboard reply arrives last. It must not re-lock the panel.
    await act(async () => {
      releaseSlow();
    });
    expect(within(inspector).getByRole("button", { name: "Reject" })).toBeEnabled();
  });

  it("keeps enabled button state and click handlers aligned across planUnavailable updates in StrictMode", async () => {
    const user = userEvent.setup();
    POST.mockResolvedValue({
      data: {
        incident_id: "INC-110305",
        started_at: "2026-10-16T11:12:00+00:00",
        mode: "APPROVAL",
        rca_enabled: true,
        approved_from: "INC-110233",
      },
      error: undefined,
    });

    const { rerender } = render(
      <StrictMode>
        <ApprovalPanel incident={fx.awaitingIncident} planUnavailable={false} onDecided={() => {}} />
      </StrictMode>,
    );
    const plan = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan, true);
    fireEvent.scroll(plan);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );

    rerender(
      <StrictMode>
        <ApprovalPanel incident={fx.awaitingIncident} planUnavailable={true} onDecided={() => {}} />
      </StrictMode>,
    );
    expect(screen.getByRole("button", { name: "Approve repair" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    expect(POST).not.toHaveBeenCalled();

    rerender(
      <StrictMode>
        <ApprovalPanel incident={fx.awaitingIncident} planUnavailable={false} onDecided={() => {}} />
      </StrictMode>,
    );
    const approveBtn = screen.getByRole("button", { name: "Approve repair" });
    expect(approveBtn).toBeEnabled();
    await user.click(approveBtn);
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));
    await waitFor(() => expect(POST).toHaveBeenCalledTimes(1));
  });

  it("keeps approve and reject disabled after a confirmed terminal decision while waiting for parent refresh", async () => {
    const user = userEvent.setup();
    const onDecided = vi.fn();

    // 1) Approved terminal decision while panel remains mounted waiting for parent refresh
    POST.mockResolvedValueOnce({
      data: {
        incident_id: "INC-110306",
        started_at: "2026-10-16T11:13:00+00:00",
        mode: "APPROVAL",
        rca_enabled: true,
        approved_from: "INC-110233",
      },
      error: undefined,
    });
    const view1 = render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={onDecided} />);
    const plan1 = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan1, true);
    fireEvent.scroll(plan1);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));
    expect(
      await screen.findByRole("status", { name: /Decision update for INC-110233/ }),
    ).toHaveTextContent(/Approval recorded for INC-110233/);
    expect(onDecided).toHaveBeenCalledTimes(1);

    expect(screen.getByRole("button", { name: "Approve repair" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Reject" }));
    expect(POST).toHaveBeenCalledTimes(1);
    view1.unmount();

    // 2) Rejected 204 terminal decision while panel remains mounted waiting for parent refresh
    POST.mockResolvedValueOnce({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    const view2 = render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Reject" }));
    await user.type(screen.getByLabelText(/Why are you refusing/), "terminal reject disable");
    await user.click(screen.getByRole("button", { name: "Reject repair" }));
    expect(
      await screen.findByRole("status", { name: /Decision update for INC-110233/ }),
    ).toHaveTextContent(/Refusal recorded for INC-110233/);

    expect(screen.getByRole("button", { name: "Approve repair" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Reject" }));
    expect(POST).toHaveBeenCalledTimes(2);
    view2.unmount();

    // 3) Reconciled via 409 ("not awaiting") still runs GET reconciliation on first attempt, then locks both buttons;
    // nonterminal 500 error keeps retry enabled.
    POST.mockResolvedValueOnce({
      data: undefined,
      error: { detail: "boom" },
      response: new Response(null, { status: 500 }),
    });
    const view3 = render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    const plan3 = screen.getByLabelText(/Proposed plan/);
    makeScrollable(plan3, true);
    fireEvent.scroll(plan3);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/refused the approval: boom/);
    expect(screen.getByRole("button", { name: "Approve repair" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeEnabled();

    POST.mockResolvedValueOnce({
      data: undefined,
      error: { detail: "INC-110233 is not awaiting approval" },
      response: new Response(null, { status: 409 }),
    });
    GET.mockResolvedValueOnce({
      data: {
        ...fx.awaitingIncident,
        status: "ESCALATED",
        awaiting_approval: false,
        outcome: "not executed; the operator refused the plan",
      },
      error: undefined,
    });
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));
    expect(
      await screen.findByRole("status", { name: /Decision update for INC-110233/ }),
    ).toHaveTextContent(/INC-110233 status is Escalated/);
    expect(screen.getByRole("button", { name: "Approve repair" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Approve repair" }));
    expect(POST).toHaveBeenCalledTimes(4);
    view3.unmount();
  });
});

// --- fleet readouts ---------------------------------------------------------

describe("fleet metrics", () => {
  it("renders MTTR and success rate when there is data", () => {
    render(<SystemHealth system={fx.system} error="" metrics={fx.metrics} />);
    expect(screen.getByText("58.4s")).toBeInTheDocument();
    expect(screen.getByText("82%")).toBeInTheDocument();
    expect(screen.getByText("MTTR")).toBeInTheDocument();
  });

  // The count is every RESOLVED row. In APPROVAL mode a person approved each.
  it("says healed, not auto-healed, because a person approved most of them", () => {
    render(<SystemHealth system={fx.system} error="" metrics={fx.metrics} />);
    expect(screen.getByText("Healed")).toBeInTheDocument();
    expect(screen.queryByText(/auto-healed/i)).not.toBeInTheDocument();
  });

  it("shows an em dash, never a zero, when a rate has no data", () => {
    render(
      <SystemHealth
        system={fx.system}
        error=""
        metrics={{ ...fx.metrics, mttr_seconds: null, repair_success_rate: null }}
      />,
    );
    // A zero MTTR reads as "instant"; this project must not fabricate that.
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("0s")).not.toBeInTheDocument();
    expect(screen.queryByText("0%")).not.toBeInTheDocument();
  });

  it("explains the absence when there is no incident store at all", () => {
    render(<SystemHealth system={fx.system} error="" metrics={fx.emptyMetrics} />);
    expect(screen.getByText(/need persisted history/)).toBeInTheDocument();
  });

  it("no longer claims the mode is ungated", () => {
    render(<SystemHealth system={fx.system} error="" metrics={fx.metrics} />);
    expect(screen.getByText(/is enforced/)).toBeInTheDocument();
    expect(screen.queryByText(/does not gate any action/i)).not.toBeInTheDocument();
  });

  it("does not claim enforcement when the backend says there is none", () => {
    // An unreadable manifest means no policy, so nothing may run. Saying
    // "enforced" there would describe a gate that has no rules behind it.
    render(
      <SystemHealth
        system={{ ...fx.system, mode_is_enforced: false }}
        error=""
        metrics={fx.metrics}
      />,
    );
    expect(screen.getByText(/could not be read/)).toBeInTheDocument();
    expect(screen.queryByText(/is enforced/)).not.toBeInTheDocument();
  });
});

// --- accessibility ----------------------------------------------------------

describe("keyboard and labelling", () => {
  it("gives every control in the approval panel an accessible name", () => {
    render(<ApprovalPanel incident={fx.awaitingIncident} onDecided={() => {}} />);
    for (const button of screen.getAllByRole("button")) {
      expect(button).toHaveAccessibleName();
    }
  });

  it("reaches the mode segments by keyboard", async () => {
    const user = userEvent.setup();
    render(<ModeSwitch state={fx.modeState} onChanged={vi.fn()} />);
    await user.tab();
    expect(screen.getByRole("radio", { name: "Simulation" })).toHaveFocus();
  });
});

// --- the run button -----------------------------------------------------------

describe("run button", () => {
  // `api.POST` REJECTS when the control plane is down. The flag that disables
  // the button used to be cleared only on the resolve path, so it read
  // "Running" forever.
  it("comes back and says why when the control plane is unreachable", async () => {
    const user = userEvent.setup();
    POST.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<OperationsPage />);

    await user.click(screen.getByRole("button", { name: "Run loop" }));

    expect(
      await screen.findByText("Could not start a run. Is the control plane up?"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run loop" })).toBeEnabled();
  });
});
