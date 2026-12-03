/**
 * The frame every page but Operations shares: the rail, a title, one line on
 * what the page answers, and the scrolling content.
 *
 * `Section` and `Empty` moved here from the old observability page when it
 * was split into History, Logs, Metrics and Traces (ADR 0029), so the four
 * pages read as one product.
 */

import { Icon } from "./Icon";
import { Rail } from "./Rail";
import type { System } from "@/lib/api";

/** Human-readable snapshot age + UTC clock for retained/live readings. */
export function formatSnapshotAge(iso: string, nowMs = Date.now()): string {
  if (!iso) return "capture time unknown";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const elapsedS = Math.max(0, Math.round((nowMs - parsed.getTime()) / 1000));
  const rel =
    elapsedS < 5
      ? "<5s ago"
      : elapsedS < 60
        ? `${elapsedS}s ago`
        : elapsedS < 3600
          ? `${Math.floor(elapsedS / 60)}m ago`
          : `${Math.floor(elapsedS / 3600)}h ago`;
  return `${rel} (${iso.slice(11, 19)} UTC)`;
}

export function Page({
  system,
  current,
  title,
  intro,
  children,
}: {
  system: System | null;
  current: string;
  title: string;
  intro: string;
  children: React.ReactNode;
}) {
  return (
    <div style={{ display: "flex", height: "100vh", overflow: "hidden" }}>
      <Rail
        mode={system?.mode ?? "SIMULATION"}
        modeEnforced={system?.mode_is_enforced ?? false}
        current={current}
      />
      <main className="k-scroll k-page-main">
        <header style={{ marginBottom: "var(--k-space-4)", maxWidth: 1040, minWidth: 0 }}>
          <h1 style={{ overflowWrap: "anywhere" }}>{title}</h1>
          <p className="k-sm k-muted" style={{ margin: "4px 0 0", maxWidth: "76ch" }}>
            {intro}
          </p>
        </header>
        {children}
      </main>
    </div>
  );
}

export function Section({
  title,
  hint,
  children,
  right,
}: {
  title: string;
  hint: string;
  children: React.ReactNode;
  right?: React.ReactNode;
}) {
  return (
    <section style={{ marginBottom: "var(--k-space-5)", maxWidth: 1040, minWidth: 0 }}>
      <header
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: "var(--k-space-2) var(--k-space-3)",
          marginBottom: "var(--k-space-2)",
          minWidth: 0,
        }}
      >
        <h2 style={{ margin: 0, minWidth: 0, overflowWrap: "anywhere" }}>{title}</h2>
        {right}
      </header>
      <p className="k-sm k-muted" style={{ margin: "0 0 var(--k-space-3)", maxWidth: "76ch" }}>
        {hint}
      </p>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return (
    <p
      className="k-sm k-muted"
      style={{
        margin: 0,
        padding: "var(--k-space-3)",
        border: "1px dashed var(--k-border)",
        borderRadius: "var(--k-radius-sm)",
        overflowWrap: "anywhere",
      }}
    >
      {children}
    </p>
  );
}

/** What failed and what fixes it (§8 Error), with an explicit recovery action. */
export function Unreachable({
  message,
  onRetry,
  retryLabel = "Retry now",
}: {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}) {
  if (!message) return null;
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "var(--k-space-2) var(--k-space-3)",
        maxWidth: 1040,
        marginBottom: "var(--k-space-4)",
        padding: "var(--k-space-3)",
        borderRadius: "var(--k-radius-md)",
        border: "1px solid var(--k-risk-high)",
        background: "var(--k-risk-high-bg)",
        color: "var(--k-risk-high)",
        minWidth: 0,
      }}
    >
      <p
        className="k-sm"
        style={{
          margin: 0,
          display: "flex",
          alignItems: "flex-start",
          gap: 8,
          minWidth: 0,
          overflowWrap: "anywhere",
        }}
      >
        <Icon name="cross" />
        <span>{message}</span>
      </p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="k-sm"
          style={{
            minHeight: 40,
            padding: "0 var(--k-space-3)",
            borderRadius: "var(--k-radius-md)",
            border: "1px solid var(--k-risk-high)",
            background: "var(--k-surface)",
            color: "var(--k-text)",
            fontWeight: 500,
          }}
        >
          {retryLabel}
        </button>
      )}
    </div>
  );
}

/** Prior successful snapshot kept on screen after a refresh failure. */
export function RetainedNotice({
  ageIso,
  scope,
  detail,
  onRetry,
}: {
  ageIso: string;
  scope: string;
  detail?: string;
  onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "var(--k-space-2) var(--k-space-3)",
        maxWidth: 1040,
        marginBottom: "var(--k-space-3)",
        padding: "var(--k-space-3)",
        borderRadius: "var(--k-radius-md)",
        border: "1px solid var(--k-risk-med)",
        background: "var(--k-risk-med-bg)",
        color: "var(--k-risk-med)",
        minWidth: 0,
      }}
    >
      <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
        <p className="k-sm" style={{ margin: 0, fontWeight: 600 }}>
          Retained reading · captured {formatSnapshotAge(ageIso)}
        </p>
        <p className="k-xs" style={{ margin: "2px 0 0", color: "var(--k-text)" }}>
          Scope: {scope}.{detail ? ` ${detail}` : ""}
        </p>
      </div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="k-sm"
          style={{
            minHeight: 40,
            padding: "0 var(--k-space-3)",
            borderRadius: "var(--k-radius-md)",
            border: "1px solid var(--k-risk-med)",
            background: "var(--k-surface)",
            color: "var(--k-text)",
            fontWeight: 500,
          }}
        >
          Retry now
        </button>
      )}
    </div>
  );
}

export const UNREACHABLE =
  "Cannot reach the Kavach control plane. Start it with `make up`, and this page retries on its own.";
