/**
 * The live execution timeline — the component the demo is for.
 *
 * Events arrive over the WebSocket and append here. `aria-live="polite"`
 * announces each new line, because an operator using a screen reader has to be
 * able to follow the loop too (DESIGN_SYSTEM.md §10).
 *
 * It renders only what the backend sends: a stage, a status, a message and a
 * timestamp. There is no model output here. The structured diagnosis has its
 * own card; raw generations are not on the wire at all.
 */

"use client";

import { useEffect, useRef } from "react";

import { Icon, type IconName } from "../ui/Icon";
import type { LoopEvent } from "@/lib/api";

const STATUS_ICON: Record<string, IconName> = {
  started: "pending",
  ok: "check",
  failed: "cross",
  info: "info",
};

const STATUS_COLOUR: Record<string, string> = {
  started: "var(--k-state-detected)",
  ok: "var(--k-risk-low)",
  failed: "var(--k-risk-high)",
  info: "var(--k-text-muted)",
};

const clock = (iso: string): string => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleTimeString("en-GB");
};

export function Timeline({
  events,
  connected,
}: {
  events: LoopEvent[];
  connected: boolean;
}) {
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [events.length]);

  return (
    <section
      aria-labelledby="timeline-heading"
      style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1, minWidth: 0 }}
    >
      <header
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: "var(--k-space-2) var(--k-space-3)",
          marginBottom: "var(--k-space-3)",
        }}
      >
        <h2 id="timeline-heading">Execution timeline</h2>
        <span
          className="k-xs"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            color: connected ? "var(--k-risk-low)" : "var(--k-risk-med)",
          }}
        >
          <Icon name={connected ? "activity" : "pending"} />
          {connected ? "Live · streaming" : "Disconnected · reconnecting"} ·{" "}
          {events.length} {events.length === 1 ? "event" : "events"}
        </span>
      </header>

      {!connected && events.length > 0 && (
        <p
          role="status"
          className="k-xs"
          style={{
            margin: "0 0 var(--k-space-2)",
            padding: "4px 8px",
            borderRadius: "var(--k-radius-sm)",
            border: "1px solid var(--k-border)",
            background: "var(--k-surface-sunken)",
            color: "var(--k-risk-med)",
          }}
        >
          Live updates disconnected — showing {events.length} stored/retained{" "}
          {events.length === 1 ? "event" : "events"} while reconnecting.
        </p>
      )}

      {events.length === 0 ? (
        <p className="k-sm k-muted" style={{ margin: 0 }}>
          {connected
            ? "No events yet. Start a loop run to watch detection, diagnosis, validation, repair and verification arrive here as they happen."
            : "No events recorded yet and live stream is disconnected (reconnecting automatically). Stored events appear when an incident is selected."}
        </p>
      ) : (
        <ol
          className="k-scroll"
          aria-live="polite"
          aria-relevant="additions"
          style={{
            listStyle: "none",
            margin: 0,
            padding: 0,
            flex: 1,
            minHeight: 0,
          }}
        >
          {events.map((event) => (
            <li
              // seq restarts with the API process; seq + at does not repeat.
              key={`${event.seq}|${event.at}`}
              style={{
                display: "grid",
                gridTemplateColumns: "72px 16px minmax(0, 1fr)",
                gap: "var(--k-space-3)",
                alignItems: "start",
                padding: "7px 0",
                borderBottom: "1px solid var(--k-border-subtle)",
              }}
            >
              <time
                className="k-mono-sm k-faint"
                dateTime={event.at}
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {clock(event.at)}
              </time>
              <span
                style={{
                  color: STATUS_COLOUR[event.status] ?? "var(--k-text-muted)",
                  display: "flex",
                  marginTop: 3,
                }}
              >
                <Icon name={STATUS_ICON[event.status] ?? "info"} />
              </span>
              <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                <span className="k-mono-sm" style={{ color: "var(--k-text-muted)" }}>
                  {event.stage}
                </span>{" "}
                <span className="k-sm">{event.message}</span>
                <span className="k-sr-only">
                  {" "}
                  Status: {event.status}.
                </span>
              </span>
            </li>
          ))}
          <li ref={end as never} aria-hidden="true" />
        </ol>
      )}
    </section>
  );
}
