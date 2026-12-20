"use client";

import { useState } from "react";
import { formatCents } from "@/lib/products";
import type { Order } from "@/lib/types";

export default function OrderList({ initialOrders }: { initialOrders: Order[] }) {
  const [orders, setOrders] = useState(initialOrders);
  const [error, setError] = useState("");

  async function refund(orderId: string) {
    setError("");
    const res = await fetch(`/api/orders/${orderId}/refund`, { method: "POST" });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      setError(data?.error ?? `Refund failed (${res.status})`);
      return;
    }
    setOrders((list) => list.map((o) => (o.id === orderId ? (data.order as Order) : o)));
  }

  if (!orders.length) return <p>No orders yet.</p>;
  return (
    <>
      {error ? <p role="alert">{error}</p> : null}
      <ul className="orders">
        {orders.map((order) => (
          <li key={order.id} className="card">
            <p>
              <strong>{order.id}</strong> — {order.status} — {formatCents(order.totalCents)}
            </p>
            <ul>
              {order.lines.map((line) => (
                <li key={line.productId}>
                  {line.name} × {line.quantity}
                </li>
              ))}
            </ul>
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
            {order.refundRef ? <p>Refund: {order.refundRef}</p> : null}
            {order.status === "PAID" ? (
              <button type="button" onClick={() => refund(order.id)}>
                Refund
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </>
  );
}
