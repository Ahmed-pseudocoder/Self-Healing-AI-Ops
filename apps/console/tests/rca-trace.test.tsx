/**
 * Phase 4 regression suite: observed symptom -> cited evidence (and missing
 * citations) -> model suggestion vs validator/gate decision -> prepared/parked/
 * denied/executed action -> truthful verification & automatic rollback trace.
 */

import { render, screen, waitFor, within } from "@testing-library/react";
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
import { ActionPlan } from "@/components/incident/ActionPlan";
import { DiagnosisCard } from "@/components/incident/DiagnosisCard";
import { SymptomCard } from "@/components/incident/SymptomCard";
import { VerificationStrip } from "@/components/incident/VerificationStrip";
import type { Incident, IncidentSummary } from "@/lib/api";

import * as fx from "./fixtures";

beforeEach(() => {
  GET.mockReset().mockResolvedValue({ data: undefined, error: undefined });
  PUT.mockReset().mockResolvedValue({ data: fx.modeState, error: undefined });
  POST.mockReset().mockResolvedValue({ data: {}, error: undefined });
  window.history.replaceState({}, "", "/");
});

const summaryOf = (inc: Incident): IncidentSummary => ({
  incident_id: inc.incident_id,
  project: inc.project,
  status: inc.status,
  detected_at: inc.detected_at,
  resolved_at: inc.resolved_at,
  fault_class: inc.fault_class ?? null,
  fault_name: inc.fault_name ?? null,
  service: inc.service ?? null,
  diagnosed_by: inc.diagnosed_by,
  outcome: inc.outcome,
  app_id: inc.app_id,
  resolution_status: inc.resolution_status,
  applied_fix: inc.applied_fix,
});

describe("phase 4 observed symptom, RCA trace, and remediation lifecycle", () => {
  it("walks symptom -> keyboard/pointer evidence citation (with retrieval metric honesty) -> action -> verification", async () => {
    const user = userEvent.setup();
    const withDetectionSignals: Incident = {
      ...fx.resolvedIncident,
      detection: {
        ...fx.resolvedIncident.detection!,
        evidence: [
          {
            kind: "metric",
            source: "retrieval_chunks_kept",
            value: "0.0",
            expected: ">= 1",
            supports_fault: true,
          },
        ],
      },
    };
    const rows = [summaryOf(withDetectionSignals)];
    GET.mockImplementation((path: string) => {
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
        return Promise.resolve({ data: withDetectionSignals, error: undefined });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });

    // 1. Observed symptom leads cleanly
    await within(inspector).findByText("Observed symptom");
    expect(within(inspector).getByText("RETRIEVAL_COLLAPSE")).toBeInTheDocument();
    expect(within(inspector).getByText(/similarity healthy at 0\.658 while zero chunks were kept/)).toBeInTheDocument();

    // 2. Diagnosis shows uncalibrated confidence, model suggestion, validator acceptance, and cited EV-* button
    expect(within(inspector).getByText(/Uncalibrated: the model's own number/)).toBeInTheDocument();
    expect(within(inspector).getByText(/Model suggestion:/)).toHaveTextContent("rollback_config");
    expect(within(inspector).getByText(/Validation accepted · approved action rollback_config/)).toBeInTheDocument();

    // Open EV-M02 via keyboard Enter on the citation button
    const evM02Citation = within(inspector).getByRole("button", { name: "EV-M02" });
    evM02Citation.focus();
    await user.keyboard("{Enter}");
    expect(
      await within(inspector).findByText(/Monitored app retrieval metric \(target telemetry\)/),
    ).toBeInTheDocument();

    // 3. ActionPlan shows gate decision & execution; VerificationStrip shows passed probes
    expect(within(inspector).getByText(/Gate: Allow auto/)).toBeInTheDocument();
    expect(within(inspector).getByText(/Executed, with the inverse recorded before the write/)).toBeInTheDocument();
    expect(within(inspector).getByText("18.4s of 120s budget")).toBeInTheDocument();
  });

  it("handles detection without RCA cleanly and keeps NO_FAULT runs concise without empty noise", () => {
    const detOnly: Incident = {
      ...fx.resolvedIncident,
      incident_id: "INC-DET-ONLY",
      diagnosed_by: "deterministic",
      rca: null,
      detection: {
        verdict: "ENDPOINT_OUTAGE",
        fault_class: "F01",
        fault_name: "endpoint_outage",
        concluded_at: "2026-10-16T11:00:00+00:00",
        service: "backend",
        reasons: ["llm_error_ratio 1.0 exceeded threshold"],
        evidence: [
          {
            kind: "metric",
            source: "llm_error_ratio",
            value: "1.0",
            expected: "< 0.05",
            supports_fault: true,
          },
        ],
        pre_verification: null,
      },
    };
    const { unmount } = render(
      <>
        <SymptomCard incident={detOnly} detection={detOnly.detection ?? null} />
        <DiagnosisCard
          rca={null}
          onCitationClick={() => {}}
          incidentStatus={detOnly.status}
          diagnosedBy={detOnly.diagnosed_by}
        />
      </>,
    );
    expect(screen.getByText("ENDPOINT_OUTAGE")).toBeInTheDocument();
    expect(screen.getByText(/llm_error_ratio 1\.0 exceeded threshold/)).toBeInTheDocument();
    expect(screen.getByText("llm_error_ratio")).toBeInTheDocument();
    expect(
      screen.getByText(/No LLM root-cause analysis was recorded for this run \(deterministic\)/),
    ).toBeInTheDocument();
    unmount();

    const noFault: Incident = {
      ...fx.resolvedIncident,
      incident_id: "INC-NO-FAULT",
      status: "NO_FAULT",
      fault_class: null,
      fault_name: null,
      diagnosed_by: "",
      outcome: "target healthy; no fault detected",
      rca: null,
      decision: null,
      action: null,
      planned_action: null,
      verification: null,
      unwind: null,
      detection: {
        verdict: "NO_FAULT",
        fault_class: null,
        fault_name: null,
        concluded_at: "2026-10-16T11:05:00+00:00",
        service: "backend",
        reasons: ["all probes within SLO thresholds"],
        evidence: [],
        pre_verification: null,
      },
    };
    GET.mockImplementation((path: string) => {
      if (path === "/v1/system") return Promise.resolve({ data: fx.system, error: undefined });
      if (path === "/v1/mode") return Promise.resolve({ data: fx.modeState, error: undefined });
      if (path === "/v1/metrics") return Promise.resolve({ data: fx.metrics, error: undefined });
      if (path === "/v1/auto-check") {
        return Promise.resolve({
          data: { enabled: false, every_s: 300, next_at: null, last_at: null, last_result: "" },
          error: undefined,
        });
      }
      if (path === "/v1/incidents") return Promise.resolve({ data: [summaryOf(noFault)], error: undefined });
      if (path === "/v1/incidents/{incident_id}") return Promise.resolve({ data: noFault, error: undefined });
      if (path === "/v1/incidents/{incident_id}/events") return Promise.resolve({ data: [], error: undefined });
      return Promise.resolve({ data: undefined, error: undefined });
    });

    render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    return waitFor(() => {
      expect(within(inspector).getByText("Observed symptom")).toBeInTheDocument();
      expect(within(inspector).getByText(/all probes within SLO thresholds/)).toBeInTheDocument();
      expect(within(inspector).queryByText("No evidence collected.")).not.toBeInTheDocument();
      expect(within(inspector).queryByText("No repair proposed.")).not.toBeInTheDocument();
      expect(within(inspector).queryByRole("heading", { name: "Verification" })).not.toBeInTheDocument();
    });
  });

  it("distinguishes recorded RCA errors and identifies missing EV-* citations cleanly", () => {
    const erroredRca = {
      ...fx.resolvedIncident.rca!,
      diagnosis: null,
      approved: false,
      error: "Ollama request timed out after 30s",
      evidence_problems: ["missing recent prompt digest"],
    };
    const { unmount } = render(
      <DiagnosisCard rca={erroredRca} onCitationClick={() => {}} />,
    );
    expect(screen.getByText("RCA error: Ollama request timed out after 30s")).toBeInTheDocument();
    expect(screen.getByText("missing recent prompt digest")).toBeInTheDocument();
    expect(screen.queryByText(/Not enough evidence/)).not.toBeInTheDocument();
    unmount();

    const missingCiteRca = {
      ...fx.resolvedIncident.rca!,
      diagnosis: {
        ...fx.resolvedIncident.rca!.diagnosis!,
        evidence_ids: ["EV-M01", "EV-MISSING"],
      },
    };
    render(
      <DiagnosisCard
        rca={missingCiteRca}
        onCitationClick={() => {}}
        availableEvidenceIds={["EV-M01"]}
      />,
    );
    expect(screen.getByRole("button", { name: "EV-M01" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "EV-MISSING" })).not.toBeInTheDocument();
    expect(screen.getByText("EV-MISSING (unavailable)")).toBeInTheDocument();
    expect(screen.getByText(/Missing from payload: EV-MISSING/)).toBeInTheDocument();
  });

  it("never shows denied or parked proposals as executed and renders incomplete unwind honestly", () => {
    // 1. Denied proposal (action null) + truthful verification non-run
    const deniedIncident: Incident = {
      ...fx.resolvedIncident,
      incident_id: "INC-DENIED",
      status: "ESCALATED",
      outcome: "denied by safety gate",
      action: null,
      verification: null,
      decision: {
        verdict: "DENY",
        action: "data_delete",
        risk_tier: "DENIED",
        mode: "AUTONOMOUS",
        reasons: ["deny_list: data_delete is forbidden in every mode"],
        checks: [{ name: "deny_list", passed: false, detail: "forbidden mutation" }],
        at: "2026-10-16T11:00:00+00:00",
      },
      planned_action: "data_delete",
    };
    const { unmount } = render(
      <>
        <ActionPlan
          action={null}
          plannedAction={deniedIncident.planned_action ?? null}
          decision={deniedIncident.decision ?? null}
          status={deniedIncident.status}
        />
        <VerificationStrip verification={null} incident={deniedIncident} />
      </>,
    );
    expect(screen.getByText(/Gate: Deny/)).toBeInTheDocument();
    expect(screen.getByText(/Denied by safety gate: data_delete was blocked and not executed/)).toBeInTheDocument();
    expect(screen.getByText(/Post-repair verification did not run/)).toBeInTheDocument();
    expect(screen.queryByText(/SLO window/)).not.toBeInTheDocument();
    unmount();

    // 2. Parked proposal (AWAITING_APPROVAL) + established non-run reason
    const parkedView = render(
      <>
        <ActionPlan
          action={fx.awaitingIncident.action ?? null}
          plannedAction={fx.awaitingIncident.planned_action ?? null}
          decision={fx.awaitingIncident.decision ?? null}
          status={fx.awaitingIncident.status}
          awaitingApproval
        />
        <VerificationStrip verification={null} incident={fx.awaitingIncident} />
      </>,
    );
    expect(screen.getByText(/Prepared and parked for approval — not executed yet/)).toBeInTheDocument();
    expect(
      screen.getByText(
        "Post-repair verification did not run (awaiting operator decision before executing repair).",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Executed, with the inverse recorded/)).not.toBeInTheDocument();
    parkedView.unmount();

    // 3. Finished incident with executed repair and missing verification -> honest fallback (not "did not run")
    const finishedMissingVerification: Incident = {
      ...fx.resolvedIncident,
      incident_id: "INC-FINISHED-NO-VERIF",
      status: "RESOLVED",
      verification: null,
    };
    const missingVerifView = render(
      <VerificationStrip verification={null} incident={finishedMissingVerification} />,
    );
    expect(screen.getByText("No post-repair verification recorded.")).toBeInTheDocument();
    expect(screen.queryByText(/Post-repair verification did not run/)).not.toBeInTheDocument();
    missingVerifView.unmount();

    // 4. Verification without positive budget still preserves elapsed time readout
    const noBudgetVerif = {
      ...fx.resolvedIncident.verification!,
      budget_s: 0,
      total_s: 14.2,
    };
    const noBudgetView = render(
      <VerificationStrip verification={noBudgetVerif} incident={fx.resolvedIncident} />,
    );
    expect(screen.getByText("14.2s elapsed")).toBeInTheDocument();
    noBudgetView.unmount();

    const incompleteUnwind: Incident = {
      ...fx.resolvedIncident,
      status: "ESCALATED",
      unwind: {
        attempted: 2,
        restored: 1,
        clean: false,
        failures: ["restart_service: container did not become healthy"],
      },
      action: { ...fx.resolvedIncident.action!, executed: true, reverted: true },
      verification: { ...fx.resolvedIncident.verification!, passed: false, health_ok: false },
    };
    render(
      <>
        <ActionPlan
          action={incompleteUnwind.action ?? null}
          plannedAction={incompleteUnwind.planned_action ?? null}
          unwind={incompleteUnwind.unwind ?? null}
          decision={incompleteUnwind.decision ?? null}
          status={incompleteUnwind.status}
        />
        <VerificationStrip
          verification={incompleteUnwind.verification ?? null}
          incident={incompleteUnwind}
        />
      </>,
    );
    expect(screen.getByText("Automatic rollback incomplete")).toBeInTheDocument();
    expect(screen.getByText("restart_service: container did not become healthy")).toBeInTheDocument();
  });

  it("collapses expanded evidence and removes approval controls when switching incidents", async () => {
    const user = userEvent.setup();
    const incA: Incident = { ...fx.awaitingIncident, incident_id: "INC-TRACE-A" };
    const incB: Incident = {
      ...fx.resolvedIncident,
      incident_id: "INC-TRACE-B",
      awaiting_approval: false,
    };
    const rows = [summaryOf(incA), summaryOf(incB)];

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
        return Promise.resolve({
          data: id === "INC-TRACE-B" ? incB : incA,
          error: undefined,
        });
      }
      if (path === "/v1/incidents/{incident_id}/events") {
        return Promise.resolve({ data: [], error: undefined });
      }
      return Promise.resolve({ data: undefined, error: undefined });
    });

    render(<OperationsPage />);
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    await within(inspector).findByRole("heading", { name: "Approval required" });

    // Open EV-M01 on INC-TRACE-A cleanly via its EvidenceList toggle
    await user.click(within(inspector).getByRole("button", { name: /^EV-M01/ }));
    expect(await within(inspector).findByText("0.4 to 0.9")).toBeInTheDocument();
    expect(within(inspector).getByRole("button", { name: /^EV-M01/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    // Switch to INC-TRACE-B -> approval panel disappears and EV-M01 collapses cleanly
    const stream = screen.getByRole("heading", { name: "Incidents" }).closest("section")!;
    await user.click(within(stream).getByRole("button", { name: /INC-TRACE-B/ }));

    await waitFor(() =>
      expect(within(inspector).queryByRole("heading", { name: "Approval required" })).not.toBeInTheDocument(),
    );
    expect(
      within(inspector).getByRole("button", { name: /^EV-M01/ }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("presents clear symptom -> retrieval evidence -> diagnosis -> suggested fix -> outcome & automatic rollback steps and honest API limitations", () => {
    const rolledBack: Incident = {
      ...fx.resolvedIncident,
      status: "ESCALATED",
      outcome: "NOT resolved - repair executed, verification failed, prior state restored and verified",
      action: { ...fx.resolvedIncident.action!, executed: true, reverted: true },
      unwind: { attempted: 1, restored: 1, clean: true, failures: [] },
      verification: { ...fx.resolvedIncident.verification!, passed: false, quality_ok: false },
    };

    render(
      <>
        <SymptomCard incident={rolledBack} detection={rolledBack.detection ?? null} />
        <DiagnosisCard rca={rolledBack.rca ?? null} onCitationClick={() => {}} />
        <ActionPlan
          action={rolledBack.action ?? null}
          plannedAction={rolledBack.planned_action ?? null}
          unwind={rolledBack.unwind ?? null}
          decision={rolledBack.decision ?? null}
          status={rolledBack.status}
        />
        <VerificationStrip
          verification={rolledBack.verification ?? null}
          incident={rolledBack}
        />
      </>,
    );

    expect(screen.getByText("Observed symptom")).toBeInTheDocument();
    expect(screen.getByText("Step 3 · Diagnosis")).toBeInTheDocument();
    expect(screen.getByText("Root-cause analysis (RCA)")).toBeInTheDocument();
    expect(screen.getByText("Step 4 · Suggested fix & repair plan")).toBeInTheDocument();
    expect(screen.getByText("Step 5 · Outcome & verification")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Outcome" })).toBeInTheDocument();
    expect(screen.getByText("Automatic rollback confirmed")).toBeInTheDocument();
    expect(
      screen.getByText("1 of 1 action(s) inverted and verified against the pre-state witness."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/manual operator-triggered rollback is not exposed by the API/i),
    ).toBeInTheDocument();
  });
});
