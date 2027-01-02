"use client";

import { useState } from "react";
import { FULFILLMENT_STAGES, fulfillmentProgress } from "@/lib/fulfillment";
import { formatCents } from "@/lib/products";
import type { Order, ReturnRequest } from "@/lib/types";

function refundedCents(order: Order): number {
  return order.refunds.reduce((sum, r) => sum + r.amountCents, 0);
}

function refundedQuantity(order: Order, productId: string): number {
  let total = 0;
  for (const entry of order.refunds) {
    for (const line of entry.lines) {
      if (line.productId === productId) total += line.quantity;
    }
  }
  return total;
}

const ACTIVE_RETURN_STATUSES = ["REQUESTED", "APPROVED", "IN_TRANSIT", "INSPECTED"];

export default function OrderList({
  initialOrders,
  initialReturns = [],
}: {
  initialOrders: Order[];
  initialReturns?: ReturnRequest[];
}) {
  const [orders, setOrders] = useState(initialOrders);
  const [returns, setReturns] = useState(initialReturns);
  const [error, setError] = useState("");

  async function postRefund(orderId: string, body?: unknown) {
    setError("");
    const res = await fetch(`/api/orders/${orderId}/refund`, {
      method: "POST",
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      setError(data?.error ?? `Refund failed (${res.status})`);
      return;
    }
    setOrders((list) => list.map((o) => (o.id === orderId ? (data.order as Order) : o)));
  }

  async function decideReprice(orderId: string, decision: "accept" | "decline") {
    setError("");
    const res = await fetch(`/api/orders/${orderId}/reprice`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      setError(data?.error ?? `Reprice decision failed (${res.status})`);
      return;
    }
    setOrders((list) => list.map((o) => (o.id === orderId ? (data.order as Order) : o)));
  }

  async function requestReturn(order: Order, productId: string) {
    setError("");
    const res = await fetch(`/api/orders/${order.id}/returns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        lines: [{ productId, quantity: 1 }],
        reasonCode: "CHANGED_MIND",
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      setError(data?.error ?? `Return request failed (${res.status})`);
      return;
    }
    setReturns((list) => [data.returnRequest as ReturnRequest, ...list]);
  }

  function returnableQuantity(order: Order, productId: string): number {
    const line = order.lines.find((l) => l.productId === productId);
    if (!line) return 0;
    let claimed = 0;
    for (const rma of returns) {
      if (rma.orderId !== order.id || !ACTIVE_RETURN_STATUSES.includes(rma.status)) continue;
      for (const rmaLine of rma.lines) {
        if (rmaLine.productId === productId) claimed += rmaLine.quantity;
      }
    }
    return line.quantity - refundedQuantity(order, productId) - claimed;
  }

  function refundOne(order: Order, productId: string) {
    return postRefund(order.id, {
      lines: [{ productId, quantity: 1 }],
      reason: "RETURN",
      idempotencyKey: crypto.randomUUID(),
    });
  }

  if (!orders.length) return <p>No orders yet.</p>;
  return (
    <>
      {error ? <p role="alert">{error}</p> : null}
      <ul className="orders">
        {orders.map((order) => {
          const refunded = refundedCents(order);
          const refundable = order.totalCents - refunded;
          const canRefund = order.status === "PAID" || order.status === "PARTIALLY_REFUNDED";
          return (
            <li key={order.id} className="card">
              <p>
                <strong>{order.id}</strong> — {order.status} — {formatCents(order.totalCents)}
              </p>
              <ul>
                {order.lines.map((line) => {
                  const returned = refundedQuantity(order, line.productId);
                  return (
                    <li key={line.productId}>
                      {line.name} × {line.quantity}
                      {returned > 0 ? ` (${returned} returned)` : ""}
                      {canRefund && returned < line.quantity ? (
                        <>
                          {" "}
                          <button type="button" onClick={() => refundOne(order, line.productId)}>
                            Refund 1 × {line.name}
                          </button>
                        </>
                      ) : null}
                      {order.fulfillment?.status === "DELIVERED" &&
                      returnableQuantity(order, line.productId) > 0 ? (
                        <>
                          {" "}
                          <button type="button" onClick={() => requestReturn(order, line.productId)}>
                            Return 1 × {line.name}
                          </button>
                        </>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {order.pricing ? (
                <ul aria-label="Order total breakdown">
                  <li>Subtotal: {formatCents(order.pricing.subtotalCents)}</li>
                  {order.pricing.discountCents > 0 ? (
                    <li>
                      Discount ({order.pricing.promoCode}): −{formatCents(order.pricing.discountCents)}
                    </li>
                  ) : null}
                  <li>Tax: {formatCents(order.pricing.taxCents)}</li>
                  <li>Shipping: {order.pricing.shippingCents === 0 ? "Free" : formatCents(order.pricing.shippingCents)}</li>
                  <li>Total: {formatCents(order.pricing.totalCents)}</li>
                  {order.pricing.giftCardCents > 0 ? (
                    <>
                      <li>
                        Gift card{order.giftCardLast4 ? ` ••••${order.giftCardLast4}` : ""}: −
                        {formatCents(order.pricing.giftCardCents)}
                      </li>
                      <li>Charged to card: {formatCents(order.pricing.cardCents)}</li>
                    </>
                  ) : null}
                </ul>
              ) : null}
              {order.reservation ? (
                <p>
                  Inventory hold: {order.reservation.status}
                  {order.reservation.status === "ACTIVE"
                    ? ` — reserved until ${new Date(order.reservation.expiresAt).toLocaleTimeString()} (${Math.max(
                        0,
                        Math.ceil((Date.parse(order.reservation.expiresAt) - Date.now()) / 60000),
                      )} min left)`
                    : ""}
                </p>
              ) : null}
              {order.fraud?.review?.status === "PENDING" ? (
                <p>Fraud review: held for manual review before payment capture.</p>
              ) : order.fraud?.review?.status === "REJECTED" ? (
                <p>Fraud review: rejected — order canceled.</p>
              ) : null}
              {order.priceLock ? (
                order.priceLock.status === "AWAITING_CONFIRMATION" && order.priceLock.pendingReprice ? (
                  <p>
                    Price changed after your price lock expired:{" "}
                    {formatCents(order.priceLock.pendingReprice.lockedSubtotalCents)} →{" "}
                    {formatCents(order.priceLock.pendingReprice.currentSubtotalCents)} (+
                    {formatCents(order.priceLock.pendingReprice.deltaCents)}). Confirm the new price to
                    continue, or decline to cancel.{" "}
                    <button type="button" onClick={() => decideReprice(order.id, "accept")}>
                      Confirm new price
                    </button>{" "}
                    <button type="button" onClick={() => decideReprice(order.id, "decline")}>
                      Decline and cancel
                    </button>
                  </p>
                ) : order.priceLock.status === "ACTIVE" || order.priceLock.status === "CONFIRMED" ? (
                  <p>
                    Price locked at {formatCents(order.priceLock.lockedTotalCents)} until{" "}
                    {new Date(order.priceLock.expiresAt).toLocaleTimeString()}.
                  </p>
                ) : order.priceLock.status === "PRICE_DROP_APPLIED" ? (
                  <p>Price drop applied: you saved {formatCents(order.priceLock.priceDropCents)}.</p>
                ) : order.priceLock.status === "DECLINED" ? (
                  <p>Reprice declined — order canceled.</p>
                ) : null
              ) : null}
              {order.captureRef ? <p>Capture: {order.captureRef}</p> : null}
              {(() => {
                const progress = fulfillmentProgress(order);
                return (
                  <p>
                    Fulfillment: {progress.status} ({progress.step}/{progress.totalSteps}
                    {FULFILLMENT_STAGES.map((stage, i) => `${i < progress.step ? " ✓" : " ○"} ${stage}`).join("")})
                    {progress.trackingNumber
                      ? ` — ${progress.carrier} tracking ${progress.trackingNumber}`
                      : ""}
                    {progress.deliveredAt ? ` — delivered ${new Date(progress.deliveredAt).toLocaleString()}` : ""}
                  </p>
                );
              })()}
              {order.refunds.length ? (
                <>
                  <p>
                    Refunded {formatCents(refunded)} of {formatCents(order.totalCents)}
                    {refundable > 0 ? ` — ${formatCents(refundable)} still refundable` : ""}
                  </p>
                  <ul>
                    {order.refunds.map((entry) => (
                      <li key={entry.id}>
                        {entry.refundRef} — {formatCents(entry.amountCents)} — {entry.reason} —{" "}
                        {new Date(entry.createdAt).toLocaleString()}
                        {entry.giftCardCents > 0
                          ? ` (${formatCents(entry.giftCardCents)} back to gift card, ${formatCents(entry.cardCents)} to card)`
                          : ""}
                        {entry.returnPath ? " (return path: shipped before refund)" : " (direct refund)"}
                        {entry.lines.length
                          ? ` (${entry.lines.map((l) => `${l.quantity} × ${l.productId}`).join(", ")})`
                          : " (no goods returned)"}
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
              {returns.filter((r) => r.orderId === order.id).length ? (
                <ul aria-label="Returns">
                  {returns
                    .filter((r) => r.orderId === order.id)
                    .map((rma) => (
                      <li key={rma.id}>
                        Return {rma.id} — {rma.status} —{" "}
                        {rma.lines.map((l) => `${l.quantity} × ${l.productId}`).join(", ")} — {rma.reasonCode}
                        {rma.inspection ? ` — inspection: ${rma.inspection.outcome}` : ""}
                        {rma.trackingNumber ? ` — return tracking ${rma.trackingNumber}` : ""}
                      </li>
                    ))}
                </ul>
              ) : null}
              {canRefund ? (
                <button type="button" onClick={() => postRefund(order.id)}>
                  Refund all remaining
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}
