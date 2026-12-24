"use client";

import { useState } from "react";
import { FULFILLMENT_STAGES, fulfillmentProgress } from "@/lib/fulfillment";
import { formatCents } from "@/lib/products";
import type { Order } from "@/lib/types";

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

export default function OrderList({ initialOrders }: { initialOrders: Order[] }) {
  const [orders, setOrders] = useState(initialOrders);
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
