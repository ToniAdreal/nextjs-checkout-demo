"use client";

import { useEffect, useState } from "react";
import { addToCart, cartCount, setQuantity } from "@/lib/cart";
import { searchCatalog } from "@/lib/catalogSearch";
import { DEFAULT_PRICING, priceOrder } from "@/lib/pricing";
import { PRODUCTS, formatCents } from "@/lib/products";
import type { CartItem, Order } from "@/lib/types";

const CART_KEY = "cartline-cart";
/** Small page so cursor pagination is visible against the demo catalog. */
const CATALOG_PAGE_SIZE = 3;

export default function Storefront() {
  const [cart, setCart] = useState<CartItem[]>([]);
  const [email, setEmail] = useState<string | null>(null);
  const [message, setMessage] = useState<string>("");
  const [lastOrder, setLastOrder] = useState<Order | null>(null);
  const [availability, setAvailability] = useState<Record<string, number>>({});
  const [promoCode, setPromoCode] = useState("");
  const [region, setRegion] = useState("CA");
  const [giftCardCode, setGiftCardCode] = useState("");
  const [giftCard, setGiftCard] = useState<{ balanceCents: number; status: string; version: number; last4: string } | null>(null);
  const [giftCardMessage, setGiftCardMessage] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [selectedBuckets, setSelectedBuckets] = useState<string[]>([]);
  // Cursors that led to the current page; the last one minted this page.
  // Changing the query or facets resets to the first page (a cursor from
  // another query would be CURSOR_STALE server-side).
  const [cursorStack, setCursorStack] = useState<string[]>([]);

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

  // Live breakdown preview with the same pricing rules the server applies;
  // the server still re-prices from its own catalog at checkout.
  const previewLines = cart.flatMap((item) => {
    const product = PRODUCTS.find((p) => p.id === item.productId);
    return product
      ? [{ productId: product.id, name: product.name, unitPriceCents: product.priceCents, quantity: item.quantity }]
      : [];
  });
  const preview = previewLines.length
    ? priceOrder(previewLines, DEFAULT_PRICING, { promoCode: promoCode || undefined, region }, new Date())
    : null;

  const catalog = searchCatalog(PRODUCTS, {
    q: searchQuery,
    categories: selectedCategories,
    priceBuckets: selectedBuckets,
    pageSize: CATALOG_PAGE_SIZE,
    cursor: cursorStack[cursorStack.length - 1],
  });
  const catalogResult = catalog.ok ? catalog.result : null;

  function toggleFacet(selected: string[], value: string, apply: (next: string[]) => void) {
    apply(selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]);
    setCursorStack([]);
  }

  async function checkout() {
    setMessage("");
    const idempotencyKey = `checkout-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const res = await fetch("/api/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: cart,
        idempotencyKey,
        promoCode: promoCode.trim() || undefined,
        region,
        giftCardCode: giftCardCode.trim() || undefined,
        giftCardExpectedVersion: giftCard && giftCardCode.trim() ? giftCard.version : undefined,
      }),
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
    setGiftCard(null);
    setGiftCardCode("");
    setCart([]);
    setMessage(`Order ${data.order.id} created (PENDING). Simulate the PSP capture below to mark it PAID.`);
  }

  async function checkGiftCard() {
    setGiftCardMessage("");
    const res = await fetch("/api/gift-cards/balance", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: giftCardCode.trim() }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.card) {
      setGiftCard(null);
      setGiftCardMessage(`Gift card not recognized: ${data?.error ?? res.status}`);
      return;
    }
    setGiftCard(data.card);
    setGiftCardMessage(
      `Gift card ••••${data.card.last4}: ${formatCents(data.card.balanceCents)} available (${data.card.status}).`,
    );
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
      <section aria-label="Catalog search">
        <p>
          <label>
            Search products{" "}
            <input
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setCursorStack([]);
              }}
              placeholder="notebook, mug, vinyl…"
            />
          </label>
        </p>
        {catalogResult ? (
          <>
            <p>
              Category:{" "}
              {catalogResult.facets.categories.map((facet) => (
                <label key={facet.value}>
                  <input
                    type="checkbox"
                    checked={facet.selected}
                    onChange={() => toggleFacet(selectedCategories, facet.value, setSelectedCategories)}
                  />{" "}
                  {facet.label} ({facet.count}){" "}
                </label>
              ))}
            </p>
            <p>
              Price:{" "}
              {catalogResult.facets.priceBuckets.map((facet) => (
                <label key={facet.value}>
                  <input
                    type="checkbox"
                    checked={facet.selected}
                    onChange={() => toggleFacet(selectedBuckets, facet.value, setSelectedBuckets)}
                  />{" "}
                  {facet.label} ({facet.count}){" "}
                </label>
              ))}
            </p>
            <p role="status">
              Showing {catalogResult.items.length} of {catalogResult.total} products
            </p>
          </>
        ) : (
          <p role="alert">Search unavailable: {catalog.ok ? "" : catalog.error}</p>
        )}
      </section>
      <section className="grid" aria-label="Products">
        {catalogResult && catalogResult.items.length === 0 ? <p>No products match your search.</p> : null}
        {(catalogResult?.items ?? []).map((product) => (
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
      <p>
        <button
          type="button"
          disabled={cursorStack.length === 0}
          onClick={() => setCursorStack((stack) => stack.slice(0, -1))}
        >
          Previous page
        </button>{" "}
        <button
          type="button"
          disabled={!catalogResult?.nextCursor}
          onClick={() => {
            const next = catalogResult?.nextCursor;
            if (next) setCursorStack((stack) => [...stack, next]);
          }}
        >
          Next page
        </button>
      </p>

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
            <p>
              <label>
                Promo code{" "}
                <input value={promoCode} onChange={(e) => setPromoCode(e.target.value)} placeholder="WELCOME10" />
              </label>{" "}
              <label>
                Region{" "}
                <select value={region} onChange={(e) => setRegion(e.target.value)}>
                  {Object.keys(DEFAULT_PRICING.taxRatesBps).map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </select>
              </label>
            </p>
            <p>
              <label>
                Gift card{" "}
                <input
                  value={giftCardCode}
                  onChange={(e) => {
                    setGiftCardCode(e.target.value);
                    setGiftCard(null);
                  }}
                  placeholder="GC-XXXXX-XXXXX-XXXXX-XXXXX"
                />
              </label>{" "}
              <button type="button" disabled={!giftCardCode.trim()} onClick={checkGiftCard}>
                Check balance
              </button>
            </p>
            {giftCardMessage ? <p role="status">{giftCardMessage}</p> : null}
            {preview?.ok ? (
              <ul aria-label="Order total breakdown">
                <li>Subtotal: {formatCents(preview.pricing.subtotalCents)}</li>
                {preview.pricing.discountCents > 0 ? (
                  <li>
                    Discount ({preview.pricing.promoCode}): −{formatCents(preview.pricing.discountCents)}
                  </li>
                ) : null}
                <li>
                  Tax ({preview.pricing.region} {(preview.pricing.taxRateBps / 100).toFixed(2)}%):{" "}
                  {formatCents(preview.pricing.taxCents)}
                </li>
                <li>Shipping: {preview.pricing.shippingCents === 0 ? "Free" : formatCents(preview.pricing.shippingCents)}</li>
                <li>Total: {formatCents(preview.pricing.totalCents)}</li>
                {giftCard && giftCard.status === "active" ? (
                  <>
                    <li>
                      Gift card: −{formatCents(Math.min(giftCard.balanceCents, preview.pricing.totalCents))}
                    </li>
                    <li>
                      Charged to card:{" "}
                      {formatCents(preview.pricing.totalCents - Math.min(giftCard.balanceCents, preview.pricing.totalCents))}
                    </li>
                  </>
                ) : null}
              </ul>
            ) : preview ? (
              <p role="alert">Promo not applied: {preview.error}</p>
            ) : null}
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
