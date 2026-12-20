# nextjs-checkout-demo

A product-shaped full-stack demo built with **Next.js (App Router) + React + TypeScript**: credential authentication, a storefront with a cart, and a payment checkout flow driven by a mock PSP (payment service provider) with signed callbacks. No real money moves anywhere in this repo.

## What it demonstrates

- **Authentication** — registration and login with scrypt-hashed passwords (`node:crypto`, per-user salt, constant-time comparison), `httpOnly` session cookies, 7-day session expiry, and per-email login rate limiting (5 failures per 10 minutes, cleared on success).
- **Storefront & cart** — server-defined product catalog priced in integer cents; the client cart persists in `localStorage`, but prices are always re-derived server-side at checkout.
- **Checkout state machine** — orders move `PENDING → PAID → REFUNDED`, or `PENDING → EXPIRED` when their inventory hold lapses. Checkout is idempotent: replaying the same idempotency key returns the existing order instead of creating a duplicate.
- **Mock PSP callbacks** — payment confirmation arrives as an HMAC-SHA256-signed webhook (`POST /api/webhooks/psp`, signature over the raw body, constant-time verification). Duplicate callbacks are acknowledged without re-applying; a late callback cannot resurrect a refunded order. Refunds issue a mock refund reference.
- **Order history** — signed-in users see their orders; the orders page redirects to `/login` when unauthenticated.

## Inventory reservations

Products carry stock, and checkout **reserves** it atomically: the availability check and the hold happen inside the same synchronous store update that creates the order, so concurrent checkouts cannot oversell — ten shoppers racing for the last backpack produce exactly one order and nine `INSUFFICIENT_STOCK` rejections (HTTP 409, with per-product `requested`/`available` detail). Holds last 10 minutes by default (`reservationTtlMs` is injectable); at the expiry instant the hold is released and the order becomes `EXPIRED`. A PSP capture converts the hold into a real deduction, a refund restocks, and a capture arriving after expiry is rejected because the stock may already be re-sold. `GET /api/products` exposes live `onHand`/`reserved`/`available` levels, the storefront shows availability and disables sold-out items, and the orders page shows each hold's status and remaining minutes.

Worked example: with 1 backpack on hand, checkout A reserves it (`available: 0`); checkout B for the same backpack fails with `INSUFFICIENT_STOCK { requested: 1, available: 0 }`. Ten minutes later A's hold expires, the unit returns to availability, and B's retry succeeds.

Honest boundary: the critical section is a synchronous in-process store update — the single-process analogue of a database `SELECT ... FOR UPDATE` plus a reservation row. A multi-instance deployment would need that transaction in a real database; the reservation semantics (TTL, expiry, capture-deduct, refund-restock) carry over unchanged.

## Architecture

```mermaid
flowchart LR
  Browser -->|pages + fetch| Next[Next.js App Router]
  Next --> Auth[lib/auth.ts<br/>scrypt + sessions + rate limit]
  Next --> Checkout[lib/checkout.ts<br/>order state machine]
  Auth --> Store[(lib/store.ts<br/>JSON file store)]
  Checkout --> Store
  PSP[Mock PSP] -->|signed callback| Webhook[/api/webhooks/psp/]
  Webhook --> Checkout
```

Domain logic lives in framework-free modules under `lib/` (`auth.ts`, `checkout.ts`, `store.ts`, `cart.ts`), so the security- and money-critical paths are unit-tested without booting Next.js. Route handlers under `app/api/` are thin adapters over those modules.

## Run it

```bash
npm install
npm test        # vitest: auth, checkout state machine, callback signatures, store, component
npm run build   # next build
npm run dev     # http://localhost:3000
```

Demo flow: register an account, add products to the cart, check out (order starts `PENDING`), click **Simulate PSP capture** (the demo stand-in that signs a callback exactly like the provider would and feeds it through the same verification path), then open **Orders** to see the `PAID` order and refund it.

Set `PSP_WEBHOOK_SECRET` to change the callback signing secret (a demo default is used otherwise) and `CHECKOUT_DEMO_DATA` to move the JSON data file (default `./data/store.json`).

## Honest boundaries

- **Mock PSP only.** Capture/refund references are local identifiers; no payment provider is integrated and no funds move.
- **JSON file storage.** The store writes atomically (temp file + rename) but is single-process with no locking — a demo stand-in for a real database, not a production persistence layer.
- **Sessions are server-side rows** in the same JSON store (revocable on logout), not JWTs; there is no email verification, password reset, or OAuth.
- **Rate limiting is in-memory** per process, matching the single-process demo scope.
- **Inventory is single-process**: reservations are atomic within this process's store update; there is no cross-instance locking or database transaction behind them.

## Tests

`npm test` (34 tests) covers: password hashing and session lifecycle, registration validation, login rate-limit windows, server-side pricing, checkout idempotency, inventory reservations (atomic holds, TTL expiry at the exact instant, capture deduction, refund restock, late-capture rejection, and concurrent races for the last unit), callback signature rejection (tampered body, wrong secret, missing signature), duplicate-callback acknowledgement, refund transition guards, JSON persistence round-trips, and storefront rendering/cart interaction via React Testing Library.
