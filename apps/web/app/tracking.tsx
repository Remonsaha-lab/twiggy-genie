"use client";
import { useEffect, useState } from "react";

type TrackingEvent = { status: string; timestamp: string };
type TrackingState = { order_id: string; status: string; events: TrackingEvent[] };

const steps = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
const labels: Record<string, string> = {
  PLACED: "Placed",
  ACCEPTED: "Accepted",
  PREPARING: "Preparing",
  OUT_FOR_DELIVERY: "On the way",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};

export function LiveOrderCard({ orderId }: { orderId: string }) {
  const [tracking, setTracking] = useState<TrackingState>();
  const [streamError, setStreamError] = useState("");

  useEffect(() => {
    const source = new EventSource(`/api/orders/${encodeURIComponent(orderId)}/stream`);
    source.onmessage = ev => {
      try {
        const data = JSON.parse(ev.data) as TrackingState;
        setTracking(data);
        setStreamError("");
        if (data.status === "DELIVERED" || data.status === "CANCELLED") {
          source.close();
        }
      } catch {
        // Ignore malformed keepalive frames.
      }
    };
    source.addEventListener("error", () => {
      if (source.readyState === EventSource.CLOSED) return;
      setStreamError("Live updates paused");
      source.close();
    });
    return () => source.close();
  }, [orderId]);

  if (!tracking) {
    return (
      <div className="live-track">
        <small>{streamError || "Connecting to live order tracking…"}</small>
      </div>
    );
  }

  const cancelled = tracking.status === "CANCELLED";
  const done = tracking.status === "DELIVERED" || cancelled;
  const activeIndex = steps.indexOf(tracking.status as (typeof steps)[number]);

  return (
    <div className="live-track" aria-live="polite">
      <div className="live-head">
        <span className={done ? "live-badge done" : "live-badge"}>
          {!done && <span className="live-dot" aria-hidden="true" />}
          {labels[tracking.status] ?? tracking.status}
        </span>
        {!done && <small>Live via SSE</small>}
      </div>
      {!cancelled && (
        <ol className="live-steps" aria-label="Order progress">
          {steps.map((step, i) => (
            <li key={step} className={i <= activeIndex ? "reached" : ""}>
              <span>{labels[step]}</span>
            </li>
          ))}
        </ol>
      )}
      <div className="live-events">
        {tracking.events.map((ev, i) => (
          <small key={`${ev.status}-${i}`}>
            {labels[ev.status] ?? ev.status} · {new Date(ev.timestamp).toLocaleTimeString()}
          </small>
        ))}
      </div>
    </div>
  );
}
