"use client";

import { useEffect, useState } from "react";
import { addToCart, cartCount, setQuantity } from "@/lib/cart";
import { PRODUCTS, formatCents } from "@/lib/products";
import type { CartItem, Order } from "@/lib/types";

const CART_KEY = "cartline-cart";

export default function Storefront() {
  const [cart, setCart] = useState<CartItem[]>([]);
  const [email, setEmail] = useState<string | null>(null);
  const [message, setMessage] = useState<string>("");
  const [lastOrder, setLastOrder] = useState<Order | null>(null);
  const [availability, setAvailability] = useState<Record<string, number>>({});

  useEffect(() => {
    try {
      const saved = localStorage.getItem(CART_KEY);
      if (saved) setCart(JSON.parse(saved) as CartItem[]);
    } catch {
      /* corrupted cart storage is ignored */
    }
    fetch("/api/products")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data?.products) return;
        const next: Record<string, number> = {};
        for (const p of data.products) {
          if (p.availability) next[p.id] = p.availability.available;
        }
        setAvailability(next);
      })
      .catch(() => undefined);
    fetch("/api/auth/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => setEmail(data?.user?.email ?? null))
      .catch(() => setEmail(null));
  }, []);

  useEffect(() => {
    localStorage.setItem(CART_KEY, JSON.stringify(cart));
  }, [cart]);

  const totalCents = cart.reduce((sum, item) => {
    const product = PRODUCTS.find((p) => p.id === item.productId);
    return sum + (product ? product.priceCents * item.quantity : 0);
  }, 0);

  async function checkout() {
    setMessage("");
    const idempotencyKey = `checkout-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const res = await fetch("/api/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: cart, idempotencyKey }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      setMessage(
        res.status === 401
          ? "Please log in before checking out."
          : res.status === 409
            ? "Not enough stock left for one of those items — availability changed while you shopped."
            : `Checkout failed: ${data?.error ?? res.status}`,
      );
      return;
    }
    setLastOrder(data.order as Order);
    setCart([]);
    setMessage(`Order ${data.order.id} created (PENDING). Simulate the PSP capture below to mark it PAID.`);
  }

  async function simulateCapture() {
    if (!lastOrder) return;
    const res = await fetch("/api/simulate-capture", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: lastOrder.id }),
    });
    const data = await res.json().catch(() => null);
    if (res.ok) {
      setLastOrder(data.order as Order);
      setMessage(`Capture applied: order is now ${data.order.status} (ref ${data.order.captureRef}).`);
    } else {
      setMessage(`Capture failed: ${data?.error ?? res.status}`);
    }
  }

  return (
    <main>
      <header className="topbar">
        <span className="brand">Cartline</span>
        <nav>
          {email ? (
            <>
              <span>{email}</span> · <a href="/orders">Orders</a>
            </>
          ) : (
            <>
              <a href="/login">Log in</a> · <a href="/register">Register</a>
            </>
          )}
        </nav>
      </header>

      <h1>Products</h1>
      <section className="grid" aria-label="Products">
        {PRODUCTS.map((product) => (
          <article key={product.id} className="card">
            <h2>{product.name}</h2>
            <p>{product.description}</p>
            <p className="price">{formatCents(product.priceCents)}</p>
            <p>{availability[product.id] === undefined ? `${product.stock} in stock` : availability[product.id] > 0 ? `${availability[product.id]} available` : "Sold out"}</p>
            <button
              type="button"
              disabled={availability[product.id] === 0}
              onClick={() => setCart((c) => addToCart(c, product.id))}
            >
              Add to cart
            </button>
          </article>
        ))}
      </section>

      <section aria-label="Cart">
        <h2>Cart ({cartCount(cart)})</h2>
        {cart.length === 0 ? (
          <p>Your cart is empty.</p>
        ) : (
          <>
            <ul>
              {cart.map((item) => {
                const product = PRODUCTS.find((p) => p.id === item.productId);
                if (!product) return null;
                return (
                  <li key={item.productId}>
                    {product.name} × {item.quantity} — {formatCents(product.priceCents * item.quantity)}{" "}
                    <button type="button" onClick={() => setCart((c) => setQuantity(c, item.productId, item.quantity - 1))}>
                      −
                    </button>{" "}
                    <button type="button" onClick={() => setCart((c) => setQuantity(c, item.productId, item.quantity + 1))}>
                      +
                    </button>
                  </li>
                );
              })}
            </ul>
            <p>Total: {formatCents(totalCents)}</p>
            <button type="button" onClick={checkout}>
              Check out
            </button>
          </>
        )}
        {message ? <p role="status">{message}</p> : null}
        {lastOrder && lastOrder.status === "PENDING" ? (
          <button type="button" onClick={simulateCapture}>
            Simulate PSP capture
          </button>
        ) : null}
      </section>
    </main>
  );
}
