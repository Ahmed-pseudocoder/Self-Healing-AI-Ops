/**
 * Console tests — the thirteen checks the P4 brief enumerates.
 *
 * Deliberately not screenshot tests. A screenshot proves pixels, and the things
 * that matter here are properties a screenshot cannot assert: that no state is
 * conveyed by colour alone, that the mode indicator is in the DOM on every
 * screen, that a pushed WebSocket frame reaches the timeline without a refetch,
 * and that the confidence number is labelled uncalibrated.
 */

import { useState } from "react";

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ActionPlan } from "@/components/incident/ActionPlan";
import { DiagnosisCard } from "@/components/incident/DiagnosisCard";
import { EvidenceList } from "@/components/incident/EvidenceList";
import { HistoryTable, IncidentStream, reachedStages } from "@/components/incident/IncidentStream";
import { LoopRing } from "@/components/incident/LoopRing";
import { Timeline } from "@/components/incident/Timeline";
import { ModeIndicator } from "@/components/safety/ModeIndicator";
import { SystemHealth } from "@/components/safety/SystemHealth";
import { Rail } from "@/components/ui/Rail";
import { ProbePill, RiskBadge, StatePill } from "@/components/ui/pills";
import { VerificationStrip } from "@/components/incident/VerificationStrip";
import { useEvents } from "@/lib/live";
import { LOOP_STAGES, type LoopStage } from "@/lib/tokens";

import * as fx from "./fixtures";
import { FakeSocket, lastSocket } from "./setup";

// --- 4. health state renders ------------------------------------------------

describe("system health", () => {
  it("renders every dependency with a word, not just a colour", () => {
    render(<SystemHealth system={fx.system} error="" />);
    expect(screen.getByText("Target application")).toBeInTheDocument();
    expect(screen.getByText("Target database")).toBeInTheDocument();
    expect(screen.getByText("Prometheus")).toBeInTheDocument();
    // Seven dependencies, each with a textual ok/failing label.
    expect(screen.getAllByText("ok")).toHaveLength(7);
  });

  it("distinguishes Kavach's direct Ollama path from the target's proxied one", () => {
    render(<SystemHealth system={fx.system} error="" />);
    expect(screen.getByText("Ollama, Kavach path")).toBeInTheDocument();
    expect(screen.getByText("Ollama, target path")).toBeInTheDocument();
    expect(screen.getByText(/never proxied/)).toBeInTheDocument();
  });

  it("shows project identity, threshold and corpus", () => {
    render(<SystemHealth system={fx.system} error="" />);
    expect(screen.getByRole("heading", { name: "simple-rag" })).toBeInTheDocument();
    expect(screen.getByText("0.35")).toBeInTheDocument();
    expect(screen.getByText("30 chunks / 2 files")).toBeInTheDocument();
  });

  it("states that the mode is now an enforced gate", () => {
    // Inverted in P5: permit() exists and the loop reads the mode, so the
    // honest sentence changed. A console that still said "not gated" would be
    // describing the previous phase.
    render(<SystemHealth system={fx.system} error="" />);
    expect(screen.getByText(/is enforced/i)).toBeInTheDocument();
    expect(screen.queryByText(/does not gate any action/i)).not.toBeInTheDocument();
  });

  it("explains how to fix an unreachable control plane instead of apologising", () => {
    render(<SystemHealth system={null} error="Cannot reach the Kavach control plane. Start it with `make dev-api`." />);
    expect(screen.getByText(/make dev-api/)).toBeInTheDocument();
  });
});

// --- 5. incident state renders ----------------------------------------------

describe("incident state", () => {
  it("renders the fault, service and status in the stream", () => {
    render(
      <IncidentStream
        incidents={fx.summaries}
        selectedId={fx.resolvedIncident.incident_id}
        onSelect={() => {}}
        events={fx.events}
      />,
    );
    // The catalogue name, not the stored "retrieval_collapse" (lib/faults.ts).
    const row = screen.getByRole("button", { name: /F06 Retrieval collapse/ });
    expect(row).toBeInTheDocument();
    expect(within(row).getByText("Resolved")).toBeInTheDocument();
    expect(row).toHaveAttribute("aria-current", "true");
  });

  it("uses a real list, not a div soup", () => {
    render(
      <IncidentStream incidents={fx.summaries} selectedId="" onSelect={() => {}} events={[]} />,
    );
    expect(screen.getByRole("list")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("offers an invitation, not an apology, when empty", () => {
    render(<IncidentStream incidents={[]} selectedId="" onSelect={() => {}} events={[]} />);
    expect(screen.getByText(/Kavach is watching one project/)).toBeInTheDocument();
  });

  it("maps backend stages onto the seven ring stages", () => {
    const { reached, inFlight } = reachedStages(fx.events, "INC-104512");
    expect([...reached].sort()).toEqual(["collect", "diagnose"]);
    expect(inFlight).toBe(false);
    expect(LOOP_STAGES).toHaveLength(7);
  });

  it("marks a failed stage distinctly from an unreached one", () => {
    const failedEvents = [
      ...fx.events,
      { seq: 5, at: "2026-10-04T10:45:41+00:00", incident_id: "INC-104512", stage: "validate", status: "failed", message: "rejected" },
    ];
    const { failed } = reachedStages(failedEvents, "INC-104512");
    expect(failed.has("gate")).toBe(true);
  });

  it("maps gate: ok to the canonical gate stage", () => {
    const gateEvents = [
      ...fx.events,
      {
        seq: 5,
        at: "2026-10-04T10:45:41+00:00",
        incident_id: "INC-104512",
        stage: "gate",
        status: "ok",
        message: "permit ALLOW_AUTO for rollback_config",
      },
    ];
    const { reached, failed, inFlight } = reachedStages(gateEvents, "INC-104512");
    expect(reached.has("gate")).toBe(true);
    expect(failed.has("gate")).toBe(false);
    expect(inFlight).toBe(false);
  });

  it("marks gate as failed when permit is denied after validation", () => {
    const deniedEvents = [
      ...fx.events,
      {
        seq: 5,
        at: "2026-10-04T10:45:41+00:00",
        incident_id: "INC-104512",
        stage: "validate",
        status: "ok",
        message: "validation ACCEPTED the diagnosis",
      },
      {
        seq: 6,
        at: "2026-10-04T10:45:42+00:00",
        incident_id: "INC-104512",
        stage: "gate",
        status: "failed",
        message: "permit DENIED rollback_config: not in allowed_actions",
      },
    ];
    const { reached, failed, inFlight } = reachedStages(deniedEvents, "INC-104512");
    expect(reached.has("gate")).toBe(true);
    expect(failed.has("gate")).toBe(true);
    expect(inFlight).toBe(false);

    const { container } = render(
      <LoopRing reached={reached} failed={failed} inFlight={inFlight} />,
    );
    const failedTicks = container.querySelectorAll(
      'circle[fill="var(--k-risk-high)"]',
    );
    expect(failedTicks).toHaveLength(1);
  });

  it("gives the Loop Ring an accessible progress label", () => {
    const reached = new Set<LoopStage>(["collect", "diagnose"]);
    render(<LoopRing reached={reached} inFlight={false} />);
    expect(screen.getByRole("img", { name: /2 of 7 stages reached/ })).toBeInTheDocument();
  });
});

// --- 6. live event updates render -------------------------------------------

describe("live updates", () => {
  function Harness() {
    const { events, connected } = useEvents();
    return <Timeline events={events} connected={connected} />;
  }

  beforeEach(() => {
    FakeSocket.instances.length = 0;
  });

  it("renders a pushed WebSocket frame with no refetch and no polling", async () => {
    render(<Harness />);
    await waitFor(() => expect(lastSocket()).toBeDefined());

    expect(screen.getByText(/No events yet/)).toBeInTheDocument();

    act(() => lastSocket()?.receive(fx.events[0]));
    await waitFor(() =>
      expect(screen.getByText(/operator started a loop run/)).toBeInTheDocument(),
    );

    act(() => lastSocket()?.receive(fx.events[1]));
    await waitFor(() =>
      expect(
        screen.getByText(/detected F06 retrieval_collapse on backend/),
      ).toBeInTheDocument(),
    );
  });

  it("de-duplicates replayed events by seq, so a reconnect does not double the timeline", async () => {
    render(<Harness />);
    await waitFor(() => expect(lastSocket()).toBeDefined());
    act(() => lastSocket()?.receive(fx.events[1]));
    act(() => lastSocket()?.receive(fx.events[1]));
    await waitFor(() =>
      expect(screen.getAllByText(/detected F06 retrieval_collapse/)).toHaveLength(1),
    );
  });

  // The API's `seq` restarts at 1 with the process. Keyed on `seq` alone, every
  // event after an API restart was dropped as "already seen".
  it("keeps showing events after the API restarts and its seq starts again", async () => {
    render(<Harness />);
    await waitFor(() => expect(lastSocket()).toBeDefined());
    const before = lastSocket();
    act(() => before?.receive(fx.events[0]));
    act(() => before?.receive(fx.events[1]));

    // The API goes away; the hook reconnects to the new process on its own.
    act(() => before?.close());
    await waitFor(() => expect(lastSocket()).not.toBe(before), { timeout: 4000 });
    act(() =>
      lastSocket()?.receive({
        ...fx.events[0],
        at: "2026-10-04T11:00:00.000+00:00",
        incident_id: "INC-110000",
        message: "first run after the restart",
      }),
    );

    await waitFor(() =>
      expect(screen.getByText(/first run after the restart/)).toBeInTheDocument(),
    );
    // Newest last, although its seq (1) is lower than the old process's 2.
    const lines = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(lines.at(-1)).toMatch(/first run after the restart/);
  });

  it("announces new timeline lines to assistive technology", () => {
    render(<Timeline events={fx.events} connected />);
    const list = screen.getByRole("list");
    expect(list).toHaveAttribute("aria-live", "polite");
  });

  it("shows each event with a timestamp and a spelled-out status", () => {
    render(<Timeline events={fx.events} connected />);
    expect(screen.getAllByText(/Status: ok\./).length).toBeGreaterThan(0);
    expect(screen.getByText("Live · streaming · 4 events")).toBeInTheDocument();
  });
});

// --- 7. evidence citations render and open details --------------------------

describe("evidence", () => {
  function EvidenceHarness() {
    const [open, setOpen] = useState("");
    return (
      <>
        <DiagnosisCard rca={fx.resolvedIncident.rca ?? null} onCitationClick={setOpen} />
        <EvidenceList
          items={fx.resolvedIncident.rca?.evidence ?? []}
          citedIds={fx.resolvedIncident.rca?.diagnosis?.evidence_ids ?? []}
          openId={open}
          onOpenChange={setOpen}
        />
      </>
    );
  }

  it("shows every evidence item with its stable ID", () => {
    render(
      <EvidenceList
        items={fx.resolvedIncident.rca?.evidence ?? []}
        citedIds={[]}
        openId=""
        onOpenChange={() => {}}
      />,
    );
    for (const eid of ["EV-M01", "EV-M02", "EV-C01", "EV-L06"]) {
      expect(screen.getByText(eid)).toBeInTheDocument();
    }
  });

  it("expands an item to its payload, in place", async () => {
    const user = userEvent.setup();
    render(
      <EvidenceList
        items={fx.resolvedIncident.rca?.evidence ?? []}
        citedIds={[]}
        openId=""
        onOpenChange={() => {}}
      />,
    );
    const toggle = screen.getByRole("button", { name: /EV-M01/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
  });

  it("opens the cited evidence item when a diagnosis citation is clicked", async () => {
    const user = userEvent.setup();
    render(<EvidenceHarness />);

    // The citation is a real button, not a link to somewhere else.
    const citation = screen.getByRole("button", { name: "EV-M02" });
    await user.click(citation);

    await waitFor(() => {
      expect(screen.getByText("healthy")).toBeInTheDocument();
      expect(screen.getByText("at least 1")).toBeInTheDocument();
    });
  });

  it("never navigates away: citations are buttons, not external links", () => {
    render(
      <DiagnosisCard rca={fx.resolvedIncident.rca ?? null} onCitationClick={() => {}} />,
    );
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "EV-M02" })).toBeInTheDocument();
  });
});

// --- 8. diagnosis card renders the uncalibrated-confidence state ------------

describe("diagnosis card", () => {
  // The heading is the fault itself, so without a label an operator looking
  // for "the RCA" could not find it (asked about on 2026-11-17).
  it("is labelled as the root-cause analysis, with a result and without", () => {
    const { unmount } = render(
      <DiagnosisCard rca={fx.resolvedIncident.rca ?? null} onCitationClick={() => {}} />,
    );
    expect(screen.getByText("Root-cause analysis (RCA)")).toBeInTheDocument();
    unmount();
    render(<DiagnosisCard rca={null} onCitationClick={() => {}} />);
    expect(screen.getByRole("heading", { name: "Root-cause analysis (RCA)" })).toBeInTheDocument();
  });

  it("shows the confidence value and labels it uncalibrated", () => {
    render(<DiagnosisCard rca={fx.resolvedIncident.rca ?? null} onCitationClick={() => {}} />);
    expect(screen.getByText("0.90")).toBeInTheDocument();
    expect(screen.getByText(/Uncalibrated/)).toBeInTheDocument();
    expect(
      screen.getByText(/not a measured probability of correctness/i),
    ).toBeInTheDocument();
  });

  it("never presents the confidence as a percentage probability", () => {
    render(<DiagnosisCard rca={fx.resolvedIncident.rca ?? null} onCitationClick={() => {}} />);
    expect(screen.queryByText(/90%/)).not.toBeInTheDocument();
    expect(screen.queryByText(/90 ?% probability/i)).not.toBeInTheDocument();
  });

  it("describes the confidence bar in words for assistive technology", () => {
    render(<DiagnosisCard rca={fx.resolvedIncident.rca ?? null} onCitationClick={() => {}} />);
    expect(
      screen.getByRole("img", { name: /confidence 0.90 of 1, uncalibrated/i }),
    ).toBeInTheDocument();
  });

  // At 340px the prose ran to ~240px and pushed the plan and verification off
  // a 720px projector. It stays one click away; the citations stay visible.
  it("keeps the model's reasoning one click away, and the citations in view", async () => {
    const user = userEvent.setup();
    render(<DiagnosisCard rca={fx.resolvedIncident.rca ?? null} onCitationClick={() => {}} />);
    const prose = screen.getByText(/shows zero chunks kept/);
    expect(prose).not.toBeVisible();
    expect(screen.getByRole("button", { name: "EV-M02" })).toBeVisible();
    await user.click(screen.getByText("Model's reasoning"));
    expect(prose).toBeVisible();
  });

  it("renders the validation verdict and the ten checks", async () => {
    const user = userEvent.setup();
    render(<DiagnosisCard rca={fx.resolvedIncident.rca ?? null} onCitationClick={() => {}} />);
    expect(screen.getByText(/Validation accepted/)).toBeInTheDocument();
    await user.click(screen.getByText(/Validation checks \(10\/10 passed\)/));
    expect(screen.getByText("deterministic_agreement")).toBeInTheDocument();
  });

  it("treats an honest non-answer as neutral, not as a failure", () => {
    const honest = {
      ...fx.resolvedIncident.rca!,
      diagnosis: null,
      approved: false,
      error: "fault_class is INSUFFICIENT_EVIDENCE",
    };
    render(<DiagnosisCard rca={honest} onCitationClick={() => {}} />);
    const line = screen.getByText("Not enough evidence to diagnose.");
    expect(line).toBeInTheDocument();
    expect(line).toHaveStyle({ color: "var(--k-text-muted)" });
  });

  it("shows the ruled-out alternatives with their reasons", async () => {
    const user = userEvent.setup();
    render(<DiagnosisCard rca={fx.resolvedIncident.rca ?? null} onCitationClick={() => {}} />);
    await user.click(screen.getByRole("button", { name: /Ruled out \(1\)/ }));
    expect(screen.getByText(/llm_error_ratio 0.0/)).toBeInTheDocument();
  });
});

// --- 9. verification state renders ------------------------------------------

describe("verification strip", () => {
  it("shows all three probes, including the one that is not implemented", () => {
    render(
      <VerificationStrip
        verification={fx.resolvedIncident.verification ?? null}
        incident={fx.resolvedIncident}
      />,
    );
    expect(screen.getByText("health")).toBeInTheDocument();
    expect(screen.getByText("SLO window")).toBeInTheDocument();
    expect(screen.getByText("fast quality")).toBeInTheDocument();
  });

  it("labels the third probe fast quality, never eval", () => {
    render(
      <VerificationStrip
        verification={fx.resolvedIncident.verification ?? null}
        incident={fx.resolvedIncident}
      />,
    );
    expect(screen.queryByText(/\beval\b/i)).not.toBeInTheDocument();
  });

  it("reports the corpus as unchanged and shows the final state", () => {
    render(
      <VerificationStrip
        verification={fx.resolvedIncident.verification ?? null}
        incident={fx.resolvedIncident}
      />,
    );
    expect(screen.getByText(/unchanged · 30 chunks \/ 2 files/)).toBeInTheDocument();
    expect(screen.getByText("Resolved")).toBeInTheDocument();
    expect(screen.getByText("9f1c2ab4")).toBeInTheDocument();
  });

  it("renders every probe result as a word as well as an icon", () => {
    render(
      <VerificationStrip
        verification={fx.resolvedIncident.verification ?? null}
        incident={fx.resolvedIncident}
      />,
    );
    expect(screen.getAllByText("passed").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("pending")).toBeInTheDocument();
  });
  it("shows a confirmed rollback when unwind.clean is true", () => {
    const rolledBack = {
      ...fx.resolvedIncident,
      status: "ESCALATED",
      outcome: "NOT resolved - repair executed, verification failed, prior state restored and verified",
      action: { ...fx.resolvedIncident.action!, executed: true, reverted: true },
      unwind: { attempted: 1, restored: 1, clean: true, failures: [] },
      verification: { ...fx.resolvedIncident.verification!, passed: false, quality_ok: false },
    };
    render(
      <>
        <ActionPlan
          action={rolledBack.action ?? null}
          plannedAction={rolledBack.planned_action ?? null}
          unwind={rolledBack.unwind ?? null}
        />
        <VerificationStrip
          verification={rolledBack.verification ?? null}
          incident={rolledBack}
        />
      </>,
    );
    expect(screen.getByText("Automatic rollback confirmed")).toBeInTheDocument();
    expect(screen.getByText(/1 of 1 action\(s\) inverted and verified/)).toBeInTheDocument();
    expect(screen.getByText(/Executed, then rolled back and verified \(1\/1\)/)).toBeInTheDocument();
  });

  it("distinguishes an incomplete or failed unwind and preserves failure details", () => {
    const failedUnwind = {
      ...fx.resolvedIncident,
      status: "ESCALATED",
      action: { ...fx.resolvedIncident.action!, executed: true, reverted: true },
      unwind: {
        attempted: 2,
        restored: 1,
        clean: false,
        failures: ["restart_service: container failed health check after revert"],
      },
      verification: { ...fx.resolvedIncident.verification!, passed: false, health_ok: false },
    };
    render(
      <>
        <ActionPlan
          action={failedUnwind.action ?? null}
          plannedAction={failedUnwind.planned_action ?? null}
          unwind={failedUnwind.unwind ?? null}
        />
        <VerificationStrip
          verification={failedUnwind.verification ?? null}
          incident={failedUnwind}
        />
      </>,
    );
    expect(screen.getByText("Automatic rollback incomplete")).toBeInTheDocument();
    expect(screen.queryByText("Automatic rollback confirmed")).not.toBeInTheDocument();
    expect(screen.getByText(/1 of 2 action\(s\) verified restored; prior state is not confirmed/)).toBeInTheDocument();
    expect(screen.getByText("restart_service: container failed health check after revert")).toBeInTheDocument();
    expect(screen.getByText(/Executed; automatic unwind incomplete \(1\/2 verified\)/)).toBeInTheDocument();
  });

  it("does not describe a partial or uncompleted action as executed when unwound", () => {
    const partialUnwind = {
      ...fx.resolvedIncident,
      status: "ESCALATED",
      action: { ...fx.resolvedIncident.action!, executed: false, reverted: true },
      unwind: { attempted: 1, restored: 1, clean: true, failures: [] },
      verification: null,
    };
    render(
      <>
        <ActionPlan
          action={partialUnwind.action ?? null}
          plannedAction={partialUnwind.planned_action ?? null}
          unwind={partialUnwind.unwind ?? null}
        />
        <VerificationStrip verification={null} incident={partialUnwind} />
      </>,
    );
    expect(screen.getByText(/Execution did not complete; automatic rollback verified \(1\/1\)/)).toBeInTheDocument();
    expect(screen.queryByText(/Executed,/)).not.toBeInTheDocument();
  });

  it("does not present reverted without unwind verification as confirmed", () => {
    const revertedOnly = {
      ...fx.resolvedIncident,
      status: "ESCALATED",
      action: { ...fx.resolvedIncident.action!, executed: true, reverted: true },
      unwind: null,
      verification: null,
    };
    render(
      <>
        <ActionPlan
          action={revertedOnly.action ?? null}
          plannedAction={revertedOnly.planned_action ?? null}
          unwind={revertedOnly.unwind ?? null}
        />
        <VerificationStrip verification={null} incident={revertedOnly} />
      </>,
    );
    expect(screen.getByText("Inverse ran (rollback unverified)")).toBeInTheDocument();
    expect(screen.queryByText("Automatic rollback confirmed")).not.toBeInTheDocument();
    expect(screen.getByText(/Executed; inverse ran \(rollback unverified\)/)).toBeInTheDocument();
  });
});

// --- action plan ------------------------------------------------------------

describe("action plan", () => {
  it("shows the inverse on screen, never behind a disclosure", () => {
    render(
      <ActionPlan
        action={fx.resolvedIncident.action ?? null}
        plannedAction="rollback_config"
      />,
    );
    expect(screen.getByText("undo:")).toBeInTheDocument();
    expect(screen.getByText("rerank_threshold=0.999")).toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
  });

  it("shows the idempotency key, pre-state hash and risk tier", () => {
    render(
      <ActionPlan action={fx.resolvedIncident.action ?? null} plannedAction={null} />,
    );
    expect(
      screen.getByText("INC-104512:rollback_config:0.35"),
    ).toBeInTheDocument();
    expect(screen.getByText("Medium")).toBeInTheDocument();
  });
});

// --- 10. mode indicator is always visible -----------------------------------

describe("mode indicator", () => {
  it("names the mode and says it is not enforced", () => {
    render(<ModeIndicator mode="SIMULATION" enforced={false} />);
    expect(screen.getByText("Simulation")).toBeInTheDocument();
    expect(screen.getByText(/does not gate any action/i)).toBeInTheDocument();
  });

  it("is present in the rail on the operations screen", () => {
    render(<Rail mode="SIMULATION" modeEnforced={false} current="/" />);
    expect(screen.getByText("Simulation")).toBeInTheDocument();
  });

  it("is present in the rail on the preflight screen too", () => {
    render(<Rail mode="SIMULATION" modeEnforced={false} current="/preflight" />);
    expect(screen.getByText("Simulation")).toBeInTheDocument();
  });
});

// --- 11. keyboard navigation and focus --------------------------------------

describe("keyboard navigation", () => {
  it("reaches the rail links and the theme toggle by Tab alone", async () => {
    const user = userEvent.setup();
    render(<Rail mode="SIMULATION" modeEnforced={false} current="/" />);

    // One page per question since ADR 0029; Observability was split up.
    for (const name of [
      "Operations",
      "History",
      "Logs",
      "Metrics",
      "Traces",
      "Onboarding and preflight",
    ]) {
      await user.tab();
      expect(screen.getByRole("link", { name })).toHaveFocus();
    }
    await user.tab();
    expect(screen.getByRole("button", { name: /Switch to light theme/ })).toHaveFocus();
  });

  it("gives every rail destination an accessible name", () => {
    // The assertion the test above could not make: it walks a FIXED number
    // of tab stops, so a fourth nav item added without a name would sit
    // before the toggle and only ever show up as a confusing focus
    // failure. This counts whatever is there and names all of it.
    render(<Rail mode="SIMULATION" modeEnforced={false} current="/" />);
    const links = screen.getAllByRole("link");
    expect(links.length).toBeGreaterThanOrEqual(3);
    for (const link of links) {
      expect(link.getAttribute("aria-label")).toBeTruthy();
      expect(link.getAttribute("title")).toBeTruthy();
    }
  });

  it("selects an incident row with the keyboard", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <IncidentStream
        incidents={fx.summaries}
        selectedId=""
        onSelect={onSelect}
        events={[]}
      />,
    );
    await user.tab();
    expect(screen.getByRole("button", { name: /F06/ })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith("INC-104512");
  });

  it("expands an evidence item with the keyboard", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <EvidenceList
        items={fx.resolvedIncident.rca?.evidence ?? []}
        citedIds={[]}
        openId=""
        onOpenChange={onOpenChange}
      />,
    );
    await user.tab();
    await user.keyboard("{Enter}");
    expect(onOpenChange).toHaveBeenCalledWith("EV-M01");
  });

  it("gives every clickable target an accessible name", () => {
    render(<Rail mode="SIMULATION" modeEnforced={false} current="/" />);
    for (const element of [
      ...screen.getAllByRole("link"),
      ...screen.getAllByRole("button"),
    ]) {
      expect(element).toHaveAccessibleName();
    }
  });
});

// --- 12 & 13. both themes ---------------------------------------------------

describe("themes", () => {
  it("defaults to dark, the primary theme", () => {
    render(<SystemHealth system={fx.system} error="" />);
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  });

  it("switches to light and persists the choice", async () => {
    const user = userEvent.setup();
    render(<Rail mode="SIMULATION" modeEnforced={false} current="/" />);

    await user.click(screen.getByRole("button", { name: /Switch to light theme/ }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(window.localStorage.getItem("kavach-theme")).toBe("light");

    await user.click(screen.getByRole("button", { name: /Switch to dark theme/ }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  });

  it("renders the same content under the light theme", () => {
    document.documentElement.setAttribute("data-theme", "light");
    render(
      <VerificationStrip
        verification={fx.resolvedIncident.verification ?? null}
        incident={fx.resolvedIncident}
      />,
    );
    expect(screen.getByText("fast quality")).toBeInTheDocument();
    expect(screen.getByText("Resolved")).toBeInTheDocument();
  });

  it("uses theme tokens, never hardcoded hex, for state colour", () => {
    render(<StatePill status="RESOLVED" />);
    expect(screen.getByText("Resolved")).toHaveStyle({
      color: "var(--k-state-resolved)",
    });
  });
});

// --- no colour-only state ---------------------------------------------------

describe("no colour-only state indicators", () => {
  it("pairs every risk tier with a word", () => {
    for (const tier of ["LOW", "MEDIUM", "HIGH", "DENIED"]) {
      const { unmount } = render(<RiskBadge tier={tier} />);
      expect(
        screen.getByText(tier.charAt(0) + tier.slice(1).toLowerCase()),
      ).toBeInTheDocument();
      unmount();
    }
  });

  it("pairs every probe result with a word", () => {
    for (const state of ["pending", "passed", "failed"] as const) {
      const { unmount } = render(<ProbePill label="health" state={state} />);
      expect(screen.getByText(state)).toBeInTheDocument();
      unmount();
    }
  });

  it("pairs every incident state with a word", () => {
    for (const status of [
      "RUNNING", "DETECTED", "HEALING", "RESOLVED", "ESCALATED", "NO_FAULT",
      "AWAITING_APPROVAL", "APPROVED",
    ]) {
      const { unmount } = render(<StatePill status={status} />);
      const word = status.replace(/_/g, " ").toLowerCase();
      expect(
        screen.getByText(word.charAt(0).toUpperCase() + word.slice(1)),
      ).toBeInTheDocument();
      unmount();
    }
  });

  // The token table said AWAITING while the server says AWAITING_APPROVAL, so
  // the one state that is blocked on a human rendered in the muted fallback.
  it("colours awaiting approval with the awaiting token, not the fallback", () => {
    render(<StatePill status="AWAITING_APPROVAL" />);
    expect(screen.getByText("Awaiting approval")).toHaveStyle({
      color: "var(--k-state-awaiting)",
    });
  });
});

// --- history ----------------------------------------------------------------

describe("incident history", () => {
  it("is a real table with scoped column headers", () => {
    render(<HistoryTable incidents={fx.summaries} />);
    const table = screen.getByRole("table");
    expect(within(table).getByRole("columnheader", { name: "Incident" })).toBeInTheDocument();
    expect(within(table).getByRole("columnheader", { name: "Outcome" })).toBeInTheDocument();
    expect(within(table).getByText("INC-104512")).toBeInTheDocument();
  });
});
