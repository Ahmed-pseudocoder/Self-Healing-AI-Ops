/**
 * The approval panel — DESIGN_SYSTEM.md §7.7.
 *
 * Order is fixed: diagnosis → proposed change → sandbox result → risk
 * rationale → inverse → controls. The operator learns the position.
 *
 * THE APPROVE BUTTON IS DISABLED UNTIL THE PLAN HAS BEEN SCROLLED TO ITS END.
 * Approving unread is the failure mode this product exists to prevent, and a
 * gate whose button can be clicked without looking is theatre. Rejecting needs
 * no scroll — refusing without reading is safe.
 *
 * Reject requires a reason, enforced here and again by the API, because a
 * refusal without one teaches nobody anything.
 */

"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Icon } from "../ui/Icon";
import { RiskBadge, sentence } from "../ui/pills";
import { DecisionFeedback, type DecisionOutcome } from "./DecisionFeedback";
import { api, type Incident } from "@/lib/api";
import { faultName } from "@/lib/faults";

const planReachedEnd = (el: HTMLElement | null): boolean => {
  if (!el) return false;
  // Hidden or zero-size elements cannot establish that the plan was visible.
  if (el.clientHeight <= 0 || el.scrollHeight <= 0) return false;
  // 4px of slack: sub-pixel heights otherwise make the end unreachable.
  return el.scrollHeight - el.scrollTop - el.clientHeight < 4;
};

const extractErrorDetail = (error: unknown): string => {
  if (!error || typeof error !== "object") return "";
  const record = error as { detail?: unknown };
  if (typeof record.detail === "string") return record.detail;
  if (Array.isArray(record.detail)) {
    return record.detail
      .map((item) =>
        item && typeof item === "object" && "msg" in item
          ? String((item as { msg?: unknown }).msg ?? "")
          : "",
      )
      .filter(Boolean)
      .join("; ");
  }
  return "";
};

const extractRunId = (status: string, outcome: string): string | undefined => {
  if (status !== "APPROVED") return undefined;
  const match = /fix runs as ([^\s;,.]+)/i.exec(outcome);
  return match?.[1];
};

export function ApprovalPanel({
  incident,
  onDecided,
  onOutcome,
  planUnavailable: externalPlanUnavailable = false,
}: {
  incident: Incident;
  onDecided: () => void;
  onOutcome?: (outcome: DecisionOutcome, inlineToken?: string) => void;
  planUnavailable?: boolean;
}) {
  const instanceToken = useId();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [readToEnd, setReadToEnd] = useState(false);
  const [reason, setReason] = useState("");
  // ONE value for what the operator is doing, not separate flags: prevents
  // concurrent confirmation/submission transitions and keeps `Back` / `Cancel`
  // locked while a request is in flight.
  const [phase, setPhase] = useState<
    "idle" | "confirm-approve" | "approving" | "rejecting" | "sending-reject"
  >("idle");
  // What went wrong, and whether a read-only status check is offered for it.
  // One value: the message and its check button were two flags always set
  // together, and could be set apart.
  const [notice, setNotice] = useState<{
    message: string;
    canCheck: boolean;
  } | null>(null);
  // Separate from `phase` on purpose: a status check can run while the reject
  // form stays open with its typed reason.
  const [checkingStatus, setCheckingStatus] = useState(false);
  // Whether the plan can still be decided here. "resolved" is final: once the
  // server has recorded a decision nothing reopens the panel. Was two flags
  // (planUnavailable, terminalResolved) whose ordering kept them consistent.
  const [lock, setLockState] = useState<"open" | "plan-missing" | "resolved">(
    "open",
  );
  const failed = notice?.message ?? "";
  const canCheckStatus = notice?.canCheck ?? false;
  const planUnavailable = lock === "plan-missing";
  const terminalResolved = lock === "resolved";
  const [standaloneOutcome, setStandaloneOutcome] =
    useState<DecisionOutcome | null>(null);

  const effectivePlanUnavailable = planUnavailable || externalPlanUnavailable;
  const actionsLocked = effectivePlanUnavailable || terminalResolved;
  const busy = phase === "approving" || phase === "sending-reject";
  const confirmingApprove =
    phase === "confirm-approve" || phase === "approving";
  const rejecting = phase === "rejecting" || phase === "sending-reject";

  const plan = useRef<HTMLDivElement>(null);
  const approveTriggerRef = useRef<HTMLButtonElement>(null);
  const confirmBoxRef = useRef<HTMLDivElement>(null);
  const wasConfirmingRef = useRef(false);
  // Synchronous guard against double-clicks landing before the disabled state commits.
  const sendingRef = useRef(false);
  const attemptSeqRef = useRef(0);
  // Mirrors `lock` for synchronous reads inside async handlers.
  const lockRef = useRef<"open" | "plan-missing" | "resolved">("open");
  const setLock = (next: "open" | "plan-missing" | "resolved"): void => {
    if (lockRef.current === "resolved") return;
    lockRef.current = next;
    if (mountedRef.current) setLockState(next);
  };
  const externalPlanUnavailableRef = useRef(externalPlanUnavailable);
  useLayoutEffect(() => {
    externalPlanUnavailableRef.current = externalPlanUnavailable;
  }, [externalPlanUnavailable]);
  const isPlanUnavailable = (): boolean =>
    lockRef.current === "plan-missing" || externalPlanUnavailableRef.current;
  const isResolved = (): boolean => lockRef.current === "resolved";
  const markTerminalResolved = (): void => setLock("resolved");

  const decision = incident.decision;
  const action = incident.action;
  const planActionLabel =
    action?.action ?? incident.planned_action ?? "planned repair";
  const planDigest = [
    incident.fault_class ?? "",
    incident.fault_name ?? "",
    incident.service ?? "",
    action?.action ?? "",
    JSON.stringify(action?.inverse_settings ?? null),
    JSON.stringify(action?.requested_settings ?? null),
    (decision?.reasons ?? []).join("\n"),
  ].join("|");

  const measurePlan = useCallback((): void => {
    if (planReachedEnd(plan.current)) setReadToEnd(true);
  }, []);

  // Connect ResizeObserver and window resize once per mounted panel instance so
  // ordinary polling that creates new `action`/`decision` objects does not tear
  // down and reconnect observers.
  useEffect(() => {
    measurePlan();
    const el = plan.current;
    if (!el) return;
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(measurePlan)
        : null;
    observer?.observe(el);
    window.addEventListener("resize", measurePlan);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measurePlan);
    };
  }, [measurePlan]);

  // Re-measure if rendered plan content itself changes without resizing `el`.
  useEffect(() => {
    measurePlan();
  }, [measurePlan, planDigest]);

  useEffect(() => {
    if (phase === "confirm-approve") {
      wasConfirmingRef.current = true;
      confirmBoxRef.current?.focus();
    } else if (phase === "idle" && wasConfirmingRef.current) {
      wasConfirmingRef.current = false;
      approveTriggerRef.current?.focus();
    } else if (phase === "approving") {
      wasConfirmingRef.current = false;
    }
  }, [phase]);

  const emitOutcome = (outcome: DecisionOutcome): void => {
    if (onOutcome) {
      onOutcome(outcome, mountedRef.current ? instanceToken : undefined);
    } else if (mountedRef.current) {
      setStandaloneOutcome(outcome);
    }
  };

  type ReconcileResult =
    | "reconciled"
    | "still_awaiting"
    | "missing_plan"
    | "unreachable"
    | "stale";

  const setLocalPlanUnavailable = (unavailable: boolean): void =>
    setLock(unavailable ? "plan-missing" : "open");

  const reconcileStatus = async (
    targetId: string,
    attempted: "approve" | "reject",
    contextPrefix: string,
    lostResponse: boolean,
    attemptId: number,
  ): Promise<ReconcileResult> => {
    const isStaleAttempt = (): boolean =>
      attemptId !== attemptSeqRef.current || isResolved();
    const readStartedAt = performance.now();
    try {
      const { data, error } = await api.GET("/v1/incidents/{incident_id}", {
        params: { path: { incident_id: targetId } },
      });
      if (isStaleAttempt()) return "stale";
      if (!error && data) {
        if (data.status !== "AWAITING_APPROVAL") {
          markTerminalResolved();
          setLocalPlanUnavailable(false);
          const detail =
            data.outcome || data.escalation_reason || "No further detail recorded.";
          emitOutcome({
            incidentId: targetId,
            kind: "reconciled",
            status: sentence(data.status),
            detail,
            runId: extractRunId(data.status, data.outcome),
          });
          if (mountedRef.current) {
            setNotice(null);
          }
          onDecided();
          return "reconciled";
        }
        if (!data.awaiting_approval) {
          setLocalPlanUnavailable(true);
          const missingMsg =
            `${contextPrefix} ${targetId} is still recorded as awaiting approval, but its parked executable plan is unavailable. Use control-plane recovery without replaying the decision; you can run a read-only status check again.`;
          if (mountedRef.current) {
            setNotice({ message: missingMsg, canCheck: true });
          }
          emitOutcome({
            incidentId: targetId,
            kind: "uncertain",
            attempted,
            detail: missingMsg,
            awaitingStill: false,
            readStartedAt,
          });
          return "missing_plan";
        }
        setLocalPlanUnavailable(false);
        const pendingMsg =
          `${contextPrefix} A read-only check shows ${targetId} is still awaiting approval. Check status again before retrying.`;
        if (mountedRef.current) {
          setNotice({ message: pendingMsg, canCheck: true });
        }
        emitOutcome({
          incidentId: targetId,
          kind: "uncertain",
          attempted,
          detail: pendingMsg,
          awaitingStill: true,
          readStartedAt,
        });
        return "still_awaiting";
      }
    } catch {
      if (isStaleAttempt()) return "stale";
      // Fall through to unreachable explanation.
    }
    if (isStaleAttempt()) return "stale";
    const verb = attempted === "approve" ? "approval" : "rejection";
    const unreachableMsg = lostResponse
      ? `Cannot reach the Kavach control plane to confirm whether the ${verb} for ${targetId} was recorded. Start it with \`make dev-api\`, then check status before trying again.`
      : `${contextPrefix} Cannot reach the Kavach control plane to confirm ${targetId}'s current state. Start it with \`make dev-api\`, then check status before trying again.`;
    if (mountedRef.current) {
      setNotice({ message: unreachableMsg, canCheck: true });
    }
    emitOutcome({
      incidentId: targetId,
      kind: lostResponse ? "uncertain" : "conflict",
      attempted,
      detail: unreachableMsg,
      awaitingStill: null,
      readStartedAt,
    });
    return "unreachable";
  };

  const openApproveConfirmation = (): void => {
    if (busy || !readToEnd || isPlanUnavailable() || isResolved()) {
      return;
    }
    setNotice(null);
    setPhase("confirm-approve");
  };

  const openRejectForm = (): void => {
    if (busy || isPlanUnavailable() || isResolved()) return;
    setPhase("rejecting");
  };

  const cancelApproveConfirmation = (): void => {
    if (busy) return;
    setPhase("idle");
  };

  const approve = async (): Promise<void> => {
    if (
      sendingRef.current ||
      busy ||
      isPlanUnavailable() ||
      isResolved()
    ) {
      return;
    }
    sendingRef.current = true;
    const attemptId = ++attemptSeqRef.current;
    const targetId = incident.incident_id;
    setPhase("approving");
    setNotice(null);
    setStandaloneOutcome(null);
    try {
      const { data, error, response } = await api.POST(
        "/v1/incidents/{incident_id}/approve",
        {
          params: { path: { incident_id: targetId } },
        },
      );
      if (error) {
        const detail = extractErrorDetail(error);
        if (response?.status === 409) {
          const statusResult = await reconcileStatus(
            targetId,
            "approve",
            detail || "Approval returned 409 Conflict.",
            false,
            attemptId,
          );
          if (
            statusResult === "still_awaiting" &&
            /already in flight|busy/i.test(detail)
          ) {
            const busyMsg =
              `Conflict (409): another loop run is already in flight${detail ? ` (${detail})` : ""}. Wait for it to finish, then check status before approving.`;
            if (mountedRef.current) {
              setNotice({ message: busyMsg, canCheck: true });
            }
            emitOutcome({
              incidentId: targetId,
              kind: "conflict",
              attempted: "approve",
              detail: busyMsg,
              awaitingStill: true,
            });
          } else if (
            statusResult === "unreachable" &&
            /not awaiting/i.test(detail)
          ) {
            onDecided();
          }
          return;
        }
        const message = detail
          ? `The control plane refused the approval: ${detail}`
          : "The control plane refused the approval.";
        if (mountedRef.current) setNotice({ message, canCheck: false });
        emitOutcome({
          incidentId: targetId,
          kind: "error",
          attempted: "approve",
          detail: message,
        });
        return;
      }
      if (!data) {
        await reconcileStatus(
          targetId,
          "approve",
          `Approval response for ${targetId} was empty.`,
          true,
          attemptId,
        );
        return;
      }
      markTerminalResolved();
      emitOutcome({
        incidentId: data.approved_from || targetId,
        kind: "approved",
        runId: data.incident_id,
      });
      onDecided();
    } catch {
      await reconcileStatus(
        targetId,
        "approve",
        `Approval response for ${targetId} was lost, so delivery is uncertain.`,
        true,
        attemptId,
      );
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) setPhase("idle");
    }
  };

  const reject = async (): Promise<void> => {
    if (
      sendingRef.current ||
      busy ||
      isPlanUnavailable() ||
      isResolved() ||
      reason.trim().length < 3
    ) {
      return;
    }
    sendingRef.current = true;
    const attemptId = ++attemptSeqRef.current;
    const targetId = incident.incident_id;
    setPhase("sending-reject");
    setNotice(null);
    setStandaloneOutcome(null);
    let resolvedOnServer = false;
    try {
      const { error, response } = await api.POST(
        "/v1/incidents/{incident_id}/reject",
        {
          params: { path: { incident_id: targetId } },
          body: { reason },
        },
      );
      if (error || !response?.ok) {
        const detail = extractErrorDetail(error);
        if (response?.status === 409) {
          const statusResult = await reconcileStatus(
            targetId,
            "reject",
            detail || "Rejection returned 409 Conflict.",
            false,
            attemptId,
          );
          resolvedOnServer = statusResult === "reconciled";
          if (statusResult === "unreachable" && /not awaiting/i.test(detail)) {
            onDecided();
          }
          return;
        }
        if (!response && !error) {
          const statusResult = await reconcileStatus(
            targetId,
            "reject",
            `Rejection response for ${targetId} was empty.`,
            true,
            attemptId,
          );
          resolvedOnServer = statusResult === "reconciled";
          return;
        }
        const statusSuffix =
          !detail && response ? ` (HTTP ${response.status})` : "";
        const message = detail
          ? `The control plane refused the rejection: ${detail}`
          : `The control plane refused the rejection${statusSuffix}.`;
        if (mountedRef.current) setNotice({ message, canCheck: false });
        emitOutcome({
          incidentId: targetId,
          kind: "error",
          attempted: "reject",
          detail: message,
        });
        return;
      }
      resolvedOnServer = true;
      markTerminalResolved();
      emitOutcome({
        incidentId: targetId,
        kind: "rejected",
      });
      onDecided();
    } catch {
      const statusResult = await reconcileStatus(
        targetId,
        "reject",
        `Rejection response for ${targetId} was lost, so delivery is uncertain.`,
        true,
        attemptId,
      );
      resolvedOnServer = statusResult === "reconciled";
    } finally {
      sendingRef.current = false;
      // Back to the form with the typed reason preserved unless the server
      // already recorded a terminal decision or reported the plan unavailable.
      if (mountedRef.current) {
        setPhase(resolvedOnServer || isPlanUnavailable() ? "idle" : "rejecting");
      }
    }
  };

  const checkStatus = async (): Promise<void> => {
    if (checkingStatus || busy || isResolved()) return;
    const attemptId = ++attemptSeqRef.current;
    setCheckingStatus(true);
    try {
      await reconcileStatus(
        incident.incident_id,
        rejecting ? "reject" : "approve",
        `Status check for ${incident.incident_id}:`,
        false,
        attemptId,
      );
    } finally {
      if (mountedRef.current) setCheckingStatus(false);
    }
  };

  return (
    <section
      data-approval-panel-for={incident.incident_id}
      aria-labelledby="approval-heading"
      className="k-card"
      onKeyDown={(e) => {
        if (e.key === "Escape" && phase === "confirm-approve") {
          e.preventDefault();
          cancelApproveConfirmation();
        }
      }}
      style={{
        borderColor: "var(--k-state-awaiting)",
        display: "flex",
        flexDirection: "column",
        gap: "var(--k-space-3)",
        minWidth: 0,
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <h3
          id="approval-heading"
          style={{ display: "flex", gap: 8, alignItems: "center" }}
        >
          <Icon name="shield-alert" />
          Approval required
        </h3>
        {decision && <RiskBadge tier={decision.risk_tier} />}
      </header>

      <div
        ref={plan}
        onScroll={measurePlan}
        tabIndex={0}
        aria-label="Proposed plan. Scroll to the end to enable approval."
        className="k-scroll"
        style={{
          maxHeight: 220,
          padding: "var(--k-space-3)",
          background: "var(--k-surface-sunken)",
          borderRadius: "var(--k-radius-sm)",
          display: "flex",
          flexDirection: "column",
          gap: "var(--k-space-3)",
          minWidth: 0,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <h4 className="k-xs k-faint" style={{ margin: 0, fontWeight: 500 }}>
            Diagnosis
          </h4>
          <p
            className="k-sm"
            style={{ margin: "2px 0 0", overflowWrap: "anywhere" }}
          >
            {incident.fault_class
              ? `${incident.fault_class} ${faultName(incident.fault_class, incident.fault_name)} on ${incident.service}`
              : "No diagnosis recorded"}
          </p>
        </div>

        <div style={{ minWidth: 0 }}>
          <h4 className="k-xs k-faint" style={{ margin: 0, fontWeight: 500 }}>
            Proposed change
          </h4>
          <p
            className="k-mono-sm"
            style={{ margin: "2px 0 0", overflowWrap: "anywhere" }}
          >
            {action
              ? `${action.action}: ${JSON.stringify(action.inverse_settings)} → ${JSON.stringify(action.requested_settings)}`
              : "none"}
          </p>
        </div>

        <div style={{ minWidth: 0 }}>
          <h4 className="k-xs k-faint" style={{ margin: 0, fontWeight: 500 }}>
            Sandbox
          </h4>
          <p className="k-sm k-muted" style={{ margin: "2px 0 0" }}>
            {action?.action === "apply_patch"
              ? "Passed. The patch was applied to an isolated copy of the app and its test questions passed before this plan reached you."
              : "Not tried in a sandbox. Only AI-written patches are; this repair restores a recorded value, and is checked against the test questions and undone if they fail."}
          </p>
        </div>

        <div style={{ minWidth: 0 }}>
          <h4 className="k-xs k-faint" style={{ margin: 0, fontWeight: 500 }}>
            Why it stopped here
          </h4>
          <ul className="k-sm" style={{ margin: "2px 0 0", paddingLeft: 18 }}>
            {(decision?.reasons ?? ["no recorded reason"]).map((r) => (
              <li
                key={r}
                className="k-muted"
                style={{ overflowWrap: "anywhere" }}
              >
                {r}
              </li>
            ))}
          </ul>
        </div>

        <div style={{ minWidth: 0 }}>
          <h4 className="k-xs k-faint" style={{ margin: 0, fontWeight: 500 }}>
            undo:
          </h4>
          <p
            className="k-mono-sm"
            style={{ margin: "2px 0 0", overflowWrap: "anywhere" }}
          >
            {action ? JSON.stringify(action.inverse_settings) : "—"}
          </p>
        </div>

        <p className="k-xs k-faint" style={{ margin: 0 }}>
          Approving re-checks the target first. This exact plan runs only if
          it still matches. If anything changed, your approval does not carry
          over and the new plan goes through the gate on its own.
        </p>
      </div>

      {!readToEnd && (
        <p className="k-xs" style={{ margin: 0, color: "var(--k-risk-med)" }}>
          Scroll the plan to its end before approving.
        </p>
      )}

      {(failed || (effectivePlanUnavailable && !terminalResolved)) && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--k-space-2)",
          }}
        >
          <p
            role="alert"
            className="k-sm"
            style={{
              margin: 0,
              color: "var(--k-risk-high)",
              overflowWrap: "anywhere",
            }}
          >
            {failed ||
              `The parked executable plan for ${incident.incident_id} is unavailable. Run Check status to confirm availability before approving or rejecting.`}
          </p>
          {(canCheckStatus || effectivePlanUnavailable) && !terminalResolved && (
            <div>
              <button
                type="button"
                disabled={checkingStatus || busy}
                onClick={() => void checkStatus()}
                className="k-sm"
                style={{
                  minHeight: 40,
                  padding: "0 var(--k-space-3)",
                  borderRadius: "var(--k-radius-md)",
                  border: "1px solid var(--k-border-strong)",
                  background: "var(--k-surface-raised)",
                  color: "var(--k-text)",
                }}
              >
                {checkingStatus ? "Checking status…" : "Check status"}
              </button>
            </div>
          )}
        </div>
      )}

      {standaloneOutcome &&
        !onOutcome &&
        (standaloneOutcome.kind === "approved" ||
          standaloneOutcome.kind === "rejected" ||
          standaloneOutcome.kind === "reconciled") && (
          <DecisionFeedback outcome={standaloneOutcome} focusOnMount />
        )}

      {confirmingApprove ? (
        <div
          ref={confirmBoxRef}
          tabIndex={-1}
          role="region"
          aria-labelledby="approve-confirm-heading"
          style={{
            padding: "var(--k-space-3)",
            borderRadius: "var(--k-radius-md)",
            border: "1px solid var(--k-risk-med)",
            background: "var(--k-risk-med-bg)",
            display: "flex",
            flexDirection: "column",
            gap: "var(--k-space-2)",
            minWidth: 0,
          }}
        >
          <h4
            id="approve-confirm-heading"
            className="k-sm"
            style={{
              margin: 0,
              display: "flex",
              gap: 8,
              alignItems: "center",
              color: "var(--k-risk-med)",
            }}
          >
            <Icon name="shield-alert" />
            Confirm repair approval
          </h4>
          <dl
            className="k-sm"
            style={{
              margin: 0,
              display: "grid",
              gridTemplateColumns: "auto minmax(0, 1fr)",
              gap: "2px var(--k-space-3)",
            }}
          >
            <dt className="k-xs k-faint">incident</dt>
            <dd className="k-mono-sm" style={{ margin: 0, overflowWrap: "anywhere" }}>
              {incident.incident_id}
            </dd>
            <dt className="k-xs k-faint">action</dt>
            <dd className="k-mono-sm" style={{ margin: 0, overflowWrap: "anywhere" }}>
              {planActionLabel}
              {incident.service ? ` on ${incident.service}` : ""}
            </dd>
          </dl>
          <p className="k-xs k-muted" style={{ margin: 0 }}>
            Authorizes a new healing run that re-checks the target and runs this
            exact plan only if it still matches. Press Escape or Cancel to step
            back without sending anything.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--k-space-2)" }}>
            <button
              type="button"
              disabled={busy || actionsLocked}
              onClick={() => void approve()}
              style={{
                minHeight: 40,
                padding: "0 var(--k-space-4)",
                borderRadius: "var(--k-radius-md)",
                border: "none",
                background: "var(--k-loop-gradient)",
                color: "var(--k-text-inverse)",
                fontWeight: 600,
              }}
            >
              {phase === "approving" ? "Approving…" : "Confirm approval"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={cancelApproveConfirmation}
              style={{
                minHeight: 40,
                padding: "0 var(--k-space-4)",
                borderRadius: "var(--k-radius-md)",
                border: "1px solid var(--k-border-strong)",
                background: "transparent",
                color: "var(--k-text)",
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : rejecting ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--k-space-2)",
          }}
        >
          <label className="k-xs k-muted" htmlFor="reject-reason">
            Why are you refusing? This is recorded.
          </label>
          <textarea
            id="reject-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={2}
            style={{
              font: "inherit",
              fontFamily: "var(--k-font-sans)",
              padding: "var(--k-space-2)",
              borderRadius: "var(--k-radius-sm)",
              border: "1px solid var(--k-border-strong)",
              background: "var(--k-surface-sunken)",
              color: "var(--k-text)",
              resize: "vertical",
            }}
          />
          <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--k-space-2)" }}>
            <button
              type="button"
              disabled={busy || actionsLocked || reason.trim().length < 3}
              onClick={() => void reject()}
              title={
                terminalResolved
                  ? "Decision already recorded"
                  : effectivePlanUnavailable
                    ? "Executable plan is unavailable"
                    : reason.trim().length < 3
                      ? "A rejection needs a reason"
                      : undefined
              }
              style={{
                minHeight: 40,
                padding: "0 var(--k-space-4)",
                borderRadius: "var(--k-radius-md)",
                border: "1px solid var(--k-risk-high)",
                background: "var(--k-risk-high-bg)",
                color: "var(--k-risk-high)",
              }}
            >
              Reject repair
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setPhase("idle")}
              style={{
                minHeight: 40,
                padding: "0 var(--k-space-4)",
                borderRadius: "var(--k-radius-md)",
                border: "1px solid var(--k-border)",
                background: "transparent",
                color: "var(--k-text-muted)",
              }}
            >
              Back
            </button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--k-space-2)" }}>
          <button
            ref={approveTriggerRef}
            type="button"
            disabled={busy || !readToEnd || actionsLocked}
            onClick={openApproveConfirmation}
            title={
              terminalResolved
                ? "Decision already recorded"
                : effectivePlanUnavailable
                  ? "Executable plan is unavailable"
                  : readToEnd
                    ? "Run the proposed repair"
                    : "Read the plan first"
            }
            style={{
              minHeight: 40,
              padding: "0 var(--k-space-4)",
              borderRadius: "var(--k-radius-md)",
              border: "none",
              background: "var(--k-loop-gradient)",
              color: "var(--k-text-inverse)",
              fontWeight: 600,
            }}
          >
            Approve repair
          </button>
          <button
            type="button"
            disabled={busy || actionsLocked}
            onClick={openRejectForm}
            title={
              terminalResolved
                ? "Decision already recorded"
                : effectivePlanUnavailable
                  ? "Executable plan is unavailable"
                  : undefined
            }
            style={{
              minHeight: 40,
              padding: "0 var(--k-space-4)",
              borderRadius: "var(--k-radius-md)",
              border: "1px solid var(--k-border-strong)",
              background: "transparent",
              color: "var(--k-text)",
            }}
          >
            Reject
          </button>
        </div>
      )}
    </section>
  );
}
