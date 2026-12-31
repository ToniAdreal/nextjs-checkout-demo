# nextjs-checkout-demo

A product-shaped full-stack demo built with **Next.js (App Router) + React + TypeScript**: credential authentication, a storefront with a cart, and a payment checkout flow driven by a mock PSP (payment service provider) with signed callbacks. No real money moves anywhere in this repo.

## What it demonstrates

- **Authentication** — registration and login with scrypt-hashed passwords (`node:crypto`, per-user salt, constant-time comparison), `httpOnly` session cookies, 7-day session expiry, and per-email login rate limiting (5 failures per 10 minutes, cleared on success).
- **Storefront & cart** — server-defined product catalog priced in integer cents; the client cart persists in `localStorage`, but prices are always re-derived server-side at checkout.
- **Checkout state machine** — orders move `PENDING → PAID → PARTIALLY_REFUNDED → REFUNDED`, or `PENDING → EXPIRED` when their inventory hold lapses. Checkout is idempotent: replaying the same idempotency key returns the existing order instead of creating a duplicate.
- **Mock PSP callbacks** — payment confirmation arrives as an HMAC-SHA256-signed webhook (`POST /api/webhooks/psp`, signature over the raw body, constant-time verification). Duplicate callbacks are acknowledged without re-applying; a late callback cannot resurrect a refunded order. Refunds issue a mock refund reference per ledger entry.
- **Order history** — signed-in users see their orders; the orders page redirects to `/login` when unauthenticated.
- **Pricing** — promo codes, region tax, and shipping tiers with a persisted cent-exact total breakdown (see below).
- **Gift cards / store credit** — prepaid balance ledger with fingerprint-only code storage and a version-guarded redemption split (see below).
- **Order fulfillment** — a `UNFULFILLED → FULFILLING → SHIPPED → DELIVERED` lifecycle on its own axis, with carrier/tracking capture and refund return-path flagging (see below).
- **Catalog search** — normalized token search with category/price facets and stable cursor pagination, shared by the storefront and `GET /api/products` (see below).
- **Returns (RMA)** — delivered orders can be returned inside a 30-day window through a request/approve/ship/inspect/settle workflow reconciled against the refund ledger (see below).
- **Wishlists** — guest and account lists with price-at-save snapshots, guest-to-account merge on login, price-drop flags, and one-click move-to-cart (see below).
- **Loyalty points** — earn/redeem/expiry points ledger with FIFO-by-expiry lots, tier multipliers, and refund clawback (see below).
- **Subscriptions** — recurring monthly billing with trials, prorated upgrades, scheduled downgrades, dunning retries with a grace period, and paid-through cancellation (see below).
- **Multi-currency pricing** — FX quotes in the shopper's currency with ISO 4217 minor units, exact rational conversion, markup, and quote expiry (see below).

## Inventory reservations

Products carry stock, and checkout **reserves** it atomically: the availability check and the hold happen inside the same synchronous store update that creates the order, so concurrent checkouts cannot oversell — ten shoppers racing for the last backpack produce exactly one order and nine `INSUFFICIENT_STOCK` rejections (HTTP 409, with per-product `requested`/`available` detail). Holds last 10 minutes by default (`reservationTtlMs` is injectable); at the expiry instant the hold is released and the order becomes `EXPIRED`. A PSP capture converts the hold into a real deduction, a refund restocks, and a capture arriving after expiry is rejected because the stock may already be re-sold. `GET /api/products` exposes live `onHand`/`reserved`/`available` levels, the storefront shows availability and disables sold-out items, and the orders page shows each hold's status and remaining minutes.

Worked example: with 1 backpack on hand, checkout A reserves it (`available: 0`); checkout B for the same backpack fails with `INSUFFICIENT_STOCK { requested: 1, available: 0 }`. Ten minutes later A's hold expires, the unit returns to availability, and B's retry succeeds.

Honest boundary: the critical section is a synchronous in-process store update — the single-process analogue of a database `SELECT ... FOR UPDATE` plus a reservation row. A multi-instance deployment would need that transaction in a real database; the reservation semantics (TTL, expiry, capture-deduct, refund-restock) carry over unchanged.

## Partial refunds and the refund ledger

Refunds are **ledger entries**, not a single status flip. Every refund appends an entry to the order's ledger — refund id, the order lines it returned, integer-cent amount, reason (`RETURN`, `DAMAGED`, `DUPLICATE_CHARGE`, `PRICE_ADJUSTMENT`, `OTHER`), a mock-PSP refund reference, an idempotency key, and a timestamp — and everything else is derived from that ledger: refunded totals, per-line returned quantities, and the order status (`PAID` → `PARTIALLY_REFUNDED` → `REFUNDED` when the ledger sum reaches the captured total).

Two request forms, exactly one per refund (`POST /api/orders/:id/refund`):

- **Line refunds** — `{ lines: [{ productId, quantity }], reason, idempotencyKey }`: the amount is priced from the order's own lines, and returned units restock. A line can never return more units than were bought, counted cumulatively across the ledger (`EXCEEDS_LINE_QUANTITY`, HTTP 422, names the refundable remainder).
- **Amount refunds** — `{ amountCents, reason, idempotencyKey }`: refund cents with no goods returned (a price adjustment, a goodwill credit); nothing restocks.

Both forms share one cumulative cap: total refunds never exceed the captured total (`EXCEEDS_REFUNDABLE`, HTTP 422). Replaying the same idempotency key with the same request returns the original entry without double-refunding or double-restocking — including a replay of the refund that completed the order — while reusing the key for a different request is rejected (`IDEMPOTENCY_KEY_REUSED`, HTTP 409). Posting with no body refunds everything still refundable in one entry (remaining cents allocated across the remaining lines, all outstanding units restocked). The orders page shows the ledger, the refundable balance, per-line "Refund 1 ×" buttons, and a "Refund all remaining" button.

Worked example: an order of 3 mugs + 2 sticker packs captures at $66.95. Refunding 1 mug appends a $18.99 `RETURN` entry, restocks one mug, and the order reads `PARTIALLY_REFUNDED` with $47.96 still refundable. Refunding the remaining 2 mugs and 2 sticker packs appends a $47.96 entry; the ledger now sums to $66.95, so the order is `REFUNDED` and refuses further refunds. A $50.00 amount refund in between would have left only $16.95 refundable — a further mug refund ($18.99) would be rejected with `EXCEEDS_REFUNDABLE`, while a sticker pack ($4.99) would still fit.

Honest boundary: the PSP is a mock — refund references are local identifiers and no funds move. The ledger models the bookkeeping a real integration would reconcile against provider refund objects; it does not talk to one.

## Promotions, tax, and shipping

Checkout prices an order through injected rules (`lib/pricing.ts`, sample defaults in `DEFAULT_PRICING`): **promo codes** (percent or fixed-amount, minimum subtotal, expiry, optional single-use-per-user; at most one code per order — codes never stack, and a multi-code API request is rejected as `MULTIPLE_PROMOS`), **region tax** (a rate table in basis points; tax is computed once on the *discounted* subtotal and rounds half-up per order), and **shipping tiers** by discounted subtotal with a free-shipping threshold (reaching it exactly ships free). The storefront takes a promo code and region and previews the breakdown with the same pricing function the server re-runs at checkout; `POST /api/checkout` accepts `{ promoCode, region }`.

Every order persists its breakdown — `{ subtotalCents, discountCents, taxCents, shippingCents, totalCents }` plus a per-line allocation of discount, tax, and shipping by largest remainder, so line shares always sum exactly to the order amounts. Refunds reconcile against that allocation: returning a unit refunds its share of what was actually charged (discount removed, tax added back), cumulative-rounded so returning every unit returns exactly the line's refundable total. Shipping is non-refundable by default (`refundShipping` in the pricing config changes that), so the refundable cap is the charged total minus shipping and a fully line-refunded order still lands `REFUNDED`. A single-use code is freed if its order expires uncaptured; orders written before pricing existed load with a synthesized zeroed breakdown, and checkout without pricing options keeps the legacy subtotal-only total.

Worked example: 3 mugs + 2 sticker packs subtotal $66.95. `WELCOME10`-style 10% off takes $6.70 (half-up), CA tax at 7.25% on the discounted $60.25 is $4.37, shipping is $3.99, total **$68.61**. Refunding one mug returns $18.33 — its allocated share (line subtotal $56.97 − $5.70 discount + $3.72 tax = $54.99 over 3 units) — not the $18.99 list price.

Honest boundary: the tax rates and promo table are sample configuration for the demo, not a tax engine or a promotions platform; a real deployment injects its own tables (and its own tax jurisdiction logic) through `PricingConfig`.

## Gift cards and store credit

Gift cards are a **prepaid balance ledger** (`lib/giftCards.ts`). Issuing a card (`POST /api/gift-cards`, signed-in) returns the plaintext code exactly once; only its SHA-256 fingerprint and last four characters are stored. Every balance change is a ledger entry (`ISSUE` / `REDEEM` / `REFUND` / `RELEASE` / `VOID`) carrying the balance after it, so the balance re-derives by replaying the ledger. Status is derived, never stored stale: `void` is sticky, `expired` follows the clock (at or after `expiresAt` the card no longer spends), a spent card reads `redeemed`, and a refund credited to a redeemed card reactivates it. `POST /api/gift-cards/balance` returns balance, status, and `version` — the storefront's gift-card input checks the balance and previews the split before checkout.

At checkout the balance **spends first**: `pricing.giftCardCents` covers as much of the total as the balance allows and `pricing.cardCents` is the remainder charged to the payment card, with `giftCardCents + cardCents = totalCents` to the cent. The debit lands in the same store update that creates the order; expired, void, empty, and unknown cards are refused by name (`GIFT_CARD_EXPIRED`, `GIFT_CARD_VOID`, `GIFT_CARD_EMPTY`, `UNKNOWN_GIFT_CARD`) and create no order. **Double-spend guard:** every ledger entry bumps the card's `version`, and checkout presents the version seen at balance lookup — a stale version is refused with `GIFT_CARD_VERSION_CONFLICT` instead of spending a balance that already moved. An order that expires uncaptured releases its gift-card share back to the ledger (`RELEASE`); idempotent checkout replay never debits twice.

Refunds split back to their funding sources: each refund entry records `giftCardCents` (credited back to the card) and `cardCents` (returned to the payment card), allocated proportionally to how much of the order total the card funded, computed cumulatively with half-up rounding so partial refunds reconcile to the cent. The orders page shows the split on both the order breakdown and each refund entry.

Worked example: a $20.00 gift card against two mugs ($37.98) splits `giftCardCents: 2000` + `cardCents: 1798`, leaving the card `redeemed` at $0. Refunding one mug ($18.99) credits $10.00 back to the gift card (reactivating it) and $8.99 to the payment card; refunding the second mug returns the remaining $10.00 gift share, restoring the card to $20.00. A $100.00 card against a $10.98 order (sticker pack + shipping) charges $0 to the payment card and keeps $89.02.

Honest boundary: this is a demonstration ledger, not card issuance or clearing — no gift-card network, breakage accounting, or escheatment rules are modeled, and the version guard is enforced inside the single-process store update (a multi-instance deployment would use a conditional UPDATE on the version column).


## Order fulfillment

Payment status and fulfillment are **separate axes**: an order can be `PARTIALLY_REFUNDED` and `SHIPPED` at the same time, and neither overwrites the other. Fulfillment (`lib/fulfillment.ts`) moves `UNFULFILLED → FULFILLING → SHIPPED → DELIVERED`, exactly one legal step per call (`POST /api/orders/:id/fulfillment`); skip-level jumps, repeats, and backwards moves are rejected as `INVALID_TRANSITION` with the from/to pair named. Fulfillment only starts on a captured order (`PAID` or `PARTIALLY_REFUNDED`, otherwise `ORDER_NOT_PAID`), shipping requires a carrier and a well-formed tracking number (`MISSING_CARRIER` / `MISSING_TRACKING_NUMBER` / `INVALID_TRACKING_NUMBER`), and a fully refunded order can no longer ship (`ORDER_REFUNDED`) — nothing leaves the warehouse — while a parcel already shipped can still be marked delivered after a refund. Every transition appends a timestamped history event; `shippedAt` and `deliveredAt` are recorded, and the orders page shows the stage progress (step of 3), carrier, and tracking number.

**Refund interplay:** each refund ledger entry is flagged `returnPath` at issue time. Refunds issued before shipping are direct refunds (`returnPath: false`); refunds issued once the parcel is `SHIPPED` or `DELIVERED` are return-path refunds (`returnPath: true`), because the goods are with the carrier or customer. The flag is frozen on the entry, so a later shipment never rewrites an earlier direct refund.

Worked example: a paid order of 2 mugs starts `UNFULFILLED` (step 0/3). A $5.00 price-adjustment refund lands as a direct refund. Picking starts (`FULFILLING`, step 1/3), then shipping records carrier `DemoPost` and tracking `DP-123456` (`SHIPPED`, step 2/3). Returning 1 mug now appends a `returnPath: true` entry while the earlier $5.00 entry stays direct. Delivery confirmation lands `DELIVERED` (step 3/3) with the delivery timestamp; trying to jump a fresh order straight from `UNFULFILLED` to `SHIPPED` is refused with `INVALID_TRANSITION { from: "UNFULFILLED", to: "SHIPPED" }`.

Honest boundary: fulfillment state lives in the same single-process JSON store and tracking numbers are recorded, never validated against a real carrier API — there is no carrier integration, label purchase, or delivery webhook.

## Returns (RMA) workflow

A return is an operational workflow, not an instant refund. `lib/returns.ts` runs each RMA through `REQUESTED → APPROVED/REJECTED → IN_TRANSIT → INSPECTED → REFUNDED/SCRAPPED`, one legal step per call (`POST /api/orders/:id/returns` to open one, `POST /api/orders/:id/returns/:rmaId` to advance it, `GET /api/orders/:id/returns` to list them); skip-level, repeat, and backwards moves are rejected as `INVALID_TRANSITION` with the from/to pair named. Only a `DELIVERED` order can be returned (`ORDER_NOT_DELIVERED`), and only inside the return window — delivered-at plus 30 days by default, with a request exactly at the window end still accepted and one millisecond later refused as `RETURN_WINDOW_EXPIRED` (HTTP 422, naming the window end). Opening an RMA is idempotent on the client key, and the orders page shows a "Return 1 ×" entry per delivered line plus each RMA's live status.

**Quantity claims reconcile against the refund ledger.** Returnable quantity per line is purchased minus already-refunded (ledger) minus units claimed by other active RMAs, so two open requests can never claim the same unit; over-claiming is `EXCEEDS_RETURNABLE_QUANTITY` (HTTP 422, naming the returnable remainder), duplicate lines in one request merge before the cap check, and a rejected RMA releases its claim. Return shipping records an optional carrier/tracking pair (validated as a pair, like fulfillment).

**Inspection decides restock vs scrap; settlement issues the money.** Inspection records a `RESTOCK` or `SCRAP` verdict for the parcel, and settlement must match it (`INSPECTION_OUTCOME_MISMATCH` otherwise). Settling appends to the order's existing refund ledger under the deterministic idempotency key `rma:<id>`, priced from the order's own allocated line shares like any line refund, with defective/damaged-in-transit returns recorded as `DAMAGED` and the rest as `RETURN`. A scrapped parcel still refunds the customer — its ledger lines carry `restockedQuantity: 0`, so the units count as returned for quantity caps and money reconciliation but never go back on the shelf. Settling an already-settled RMA replays the original ledger entry (refund and restock happen exactly once); if the ledger refuses settlement — for example an earlier amount refund already consumed the money — the RMA stays `INSPECTED` with `REFUND_FAILED` naming the ledger error, retryable instead of half-applied.

Worked example (real output): an order of 3 mugs delivered Dec 27 opens an RMA for 1 mug (`windowEndsAt` Jan 26, exactly 30 days later). Approval, return tracking `RT-9999`, and a `RESTOCK` inspection settle to `REFUNDED` with a $18.99 ledger entry (`returnPath: true`, key `rma:<id>`), on-hand mugs move 9 → 10, and the order reads `PARTIALLY_REFUNDED`. The same flow with a `SCRAP` verdict settles to `SCRAPPED`: the customer still gets the $18.99, on-hand does not move, and the ledger line records `restockedQuantity: 0`.

Honest boundary: the PSP is a mock and there is no carrier integration — no shipping label is generated and return tracking numbers are recorded, never validated against a carrier API. Inspection is a single verdict per parcel, not per-unit grading.

## Catalog search, facets, and cursor pagination

The catalog is searchable (`lib/catalogSearch.ts`, used by both the storefront and `GET /api/products?q=&category=&priceBucket=&pageSize=&cursor=`). Text is normalized before matching — lowercased, diacritics stripped, split on punctuation — and every query token must match (AND semantics), exactly or as a prefix. Relevance is pinned: per token, name exact (10) beats name prefix (6) beats description exact (3) beats description prefix (1); results sort by score descending, then name, then product id, so the order is total even for equal scores and equal names.

**Facets** follow standard faceted-search semantics: category counts are computed over the query plus the price filter but not the category selection itself (and vice versa for the fixed price buckets — under $10, $10–$25, $25–$100, $100 and up), so selecting a category never collapses the other category counts to zero. Products carry a `category` (`stationery`, `kitchen`, `bags`) for this.

**Pagination is cursor-based**, not offset-based. The opaque `nextCursor` encodes the sort key (score, name, id) of the last row served plus fingerprints of the catalog and of the query/filter set, sealed with a checksum; it is absent on the last page, and `pageSize` is clamped to 1–50 (default 12). A malformed or tampered cursor is a named `INVALID_CURSOR` (HTTP 400); a cursor minted before the catalog changed, or for a different query, is `CURSOR_STALE` instead of silently paging the wrong set; an unrecognized bucket is `UNKNOWN_PRICE_BUCKET`. The storefront wires the same logic to a search box, facet checkboxes with live counts, and Previous/Next paging (changing the query or facets resets to the first page); search responses still carry live availability per product.

Worked example: `GET /api/products?q=mug` returns only the Enamel Mug, with the `kitchen` facet counting 1. Paging the whole catalog at `pageSize=2` returns Day Backpack + Enamel Mug with a `nextCursor`; following it returns Field Notebook + Sticker Pack with no `nextCursor` — four products, no repeats, no gaps. Replaying that cursor after a price change returns `400 CURSOR_STALE`.

Honest boundary: this is a linear scan over the in-memory catalog, not a search engine — no inverted index, stemming, synonyms, or typo tolerance beyond prefix matching, and the cursor checksum is an integrity check, not a cryptographic MAC.

## Wishlists, guest merge, and price-drop flags

Shoppers can save products to a **wishlist** (`lib/wishlist.ts`) before they have an account. A list is keyed by owner id — `guest_…` for an anonymous shopper (minted client-side, kept in `localStorage`) or the account id when signed in — and owners are isolated: every operation names exactly one owner, a session always wins over a presented guest id, and a malformed owner id or a nonexistent account is refused as `UNKNOWN_OWNER` instead of silently creating a list. Each entry snapshots the catalog price at save time in integer cents; saving an already-saved product is idempotent (`already_saved`) and keeps the original snapshot. Out-of-stock products can be saved; unknown or discontinued ones are refused by name (`UNKNOWN_PRODUCT` / `PRODUCT_DISCONTINUED`).

**Merge on login.** `POST /api/wishlist/merge { guestId }` (session required; the account side always comes from the session cookie) folds the guest list into the account list: union by product, and on a conflict the **earlier** save — with its price snapshot — wins, whichever side it came from, so merging never rewrites the price the shopper first saved at. The result reports `added` / `kept` / `total`, the guest list is cleared, and a replayed merge is a no-op. The storefront runs this merge automatically when it loads signed-in.

**Price-drop flags.** `GET /api/wishlist` prices every entry against today's catalog: a lower current price reads `status: "price_dropped"` with `dropCents` and `dropPercent` (one decimal, half-up, computed in integers from the snapshot); equal or higher prices are not flagged. A product that left the catalog or was discontinued reads `status: "unavailable"` with a named `unavailableReason`, and the entry is retained rather than silently dropped. The storefront shows a "Save to wishlist" button per product, a wishlist panel with the drop badge, and per-item Move to cart / Remove.

**Move to cart.** `POST /api/wishlist/move-to-cart { productId, cart }` removes the entry and adds one unit to the caller's cart in the same store update. A product that cannot be bought right now is refused by name — `OUT_OF_STOCK` (live availability, reservations included), `PRODUCT_DISCONTINUED`, or `PRODUCT_UNAVAILABLE` — and the wishlist entry is **not** lost.

Worked example (real output): a guest saves the Enamel Mug at `priceAtSaveCents: 1899` on Dec 1 and the Field Notebook on Dec 2; the account had saved the same mug later at 1699. Login merge returns `{ added: 1, kept: 1, total: 2 }` and the mug keeps the earlier guest snapshot (1899, Dec 1); the guest list then reads empty. When the catalog price falls to 1519, the mug row reads `status: "price_dropped", dropCents: 380, dropPercent: 20.0` while the notebook stays `available`. Move-to-cart returns `cart: [{ productId: "sku-mug", quantity: 1 }]` and the wishlist is left with just the notebook.

Honest boundary: wishlists live in the same single-process JSON store as everything else — there is no cross-device sync, and a guest id is a bearer identifier (whoever presents it owns that guest list), which is exactly why merging into an account requires a signed-in session and takes the account from the cookie, never from the request body.

## Loyalty points ledger

Points are granted as **lots** (`lib/loyalty.ts`), each with its own expiry (365 days by default), never as a bare balance number. Spending consumes lots **FIFO by expiry** — earliest expiry first — and every debit records its lot allocations on the ledger entry, so a redemption can be audited lot by lot. The signed ledger entries sum to the spendable balance at all times.

**Earn.** `POST /api/loyalty/earn { orderId }` earns for a captured order at 1 point per whole dollar actually charged to the payment card (`pricing.cardCents` — the gift-card share earns nothing, so prepaid credit cannot double-dip), multiplied by tier: bronze 1x, silver (500 lifetime points) 1.25x, gold (2,000) 1.5x, floored, with the tier taken from lifetime earned *before* the grant. Earning is once per order under a deterministic key; a replay returns the original grant. Pending orders are `ORDER_NOT_PAID`, another shopper's order is `ORDER_NOT_OWNED`, and a fully gift-card-funded order earns zero and is refused as `NO_POINTS_EARNED` instead of minting an empty lot.

**Redeem and expiry.** `POST /api/loyalty/redeem { points, idempotencyKey }` redeems at 1 point = 1 cent of discount, minimum 100 points (`BELOW_MINIMUM_REDEEM`); overdrawing is `INSUFFICIENT_POINTS` naming the spendable balance, and nothing is debited. Expiry is **materialized**: every read and write first sweeps lots at or past `expiresAt` into `EXPIRE` ledger entries, so expired points can never be redeemed by racing the clock — a lot is spendable one millisecond before its expiry instant and gone at it. `GET /api/loyalty` returns the balance, points expiring within 30 days, lifetime earned/redeemed/expired/clawed-back totals, tier and distance to the next tier, lots in spend order, and the full ledger. **Clawback** after a refund consumes the refunded order's own lots first, then FIFO; points already spent or expired cannot be taken back, so the balance never goes negative and the unrecoverable amount is reported as `shortfallPoints`.

Worked example (real output): a captured order of 2 mugs ($37.98 charged to the card) earns 37 points as a bronze member; the same order earns 46 points for a silver member (floor of 37 x 1.25). With two lots of 200 points (one expiring in 30 days, one in 300), redeeming 250 points records allocations `[200, 50]` — the sooner-expiring lot drained first — leaving 150 points and a `discountCents` of 250.

Honest boundary: redemption records the discount value on the ledger but is not yet wired into checkout pricing — no order total is reduced by points in this demo, and there is no points liability/breakage accounting. Accounts live in the same single-process JSON store as everything else.

## Subscription recurring billing

Subscriptions (`lib/subscriptions.ts`) bill monthly plans (basic $12, pro $30, team $90, integer cents) through a `trialing -> active -> past_due -> canceled` state machine, with every charge, failure, proration, and cancellation on a billing ledger whose successful entries sum to `totalPaidCents`. `POST /api/subscriptions { planId, trialDays?, idempotencyKey }` starts one (idempotent on the key; a trial of up to 30 days charges nothing until conversion), `GET /api/subscriptions` returns the plan catalog plus each subscription's status, entitlement, next billing instant, dunning state, and ledger, and `POST /api/subscriptions/:id` runs one action per call: `process_billing` (trial conversion, renewal, dunning retry, or period-end close), `change_plan`, or `cancel`. Passing `chargeSucceeds: false` simulates a declined mock-PSP charge.

**Cycle anchor.** The billing day-of-month is clamped to month end for short months and restored afterwards — a Jan 31 anchor renews Feb 28, then Mar 31 — so the anchor never drifts. **Plan changes** split by direction: an upgrade takes effect immediately and charges the prorated difference for the remainder of the paid period (half-up integer cents; a declined proration charge keeps the old plan, `PAYMENT_FAILED`), while a downgrade is scheduled as `pendingPlanId` and takes effect at the next cycle with no refund of the current period; changing back to the current plan calls the downgrade off. Upgrades during a trial are free, since nothing has been paid yet.

**Dunning.** A failed renewal moves the subscription to `past_due` but keeps entitlement through a 7-day grace period measured from the due date, with retries at due+1d, due+3d, and due+7d (an early retry is `NOT_DUE`, plan changes while past due are `INVALID_TRANSITION`). A successful retry starts the new period at the original due date, so grace days are not free; if the grace-end retry fails the subscription is canceled with entitlement ending exactly at the grace end (`DUNNING_EXHAUSTED` on the ledger). A declined first charge starts in dunning the same way, with grace-only entitlement.

**Cancellation** honors the paid period in both modes: `immediate` flips the status now but entitlement runs to the paid-through date, `period_end` keeps the subscription live and closes it instead of renewing when the period ends. Cancelling twice, or billing a canceled subscription, is `INVALID_TRANSITION` with the from-state named.

Worked example (real output): a basic subscription started Jan 1 ($12.00 charged) upgraded to pro on Jan 16 charges a prorated $9.29 (1800-cent difference x 16/31 days remaining), for `totalPaidCents: 2129`; the Feb 1 renewal then charges the full $30.00. If that renewal is declined instead, the subscription reads `past_due` with `nextRetryAt` Feb 2 and `graceEndsAt` Feb 8, entitlement still active; a successful Feb 4 retry renews with the period Feb 1 -> Mar 1.

Honest boundary: charges are an injected mock-PSP outcome — no real payment method is stored or charged, and there is no invoice generation, tax handling, or proration credit balance; billing actions run when called (`process_billing`), not from a background scheduler.

## Multi-currency pricing and FX rounding

The catalog and ledger stay in USD cents; `lib/fx.ts` presents and quotes totals in the shopper's currency. Rates are injected (`FxTable`, sample defaults in `DEFAULT_FX`) as integer micro-units — foreign major units per one USD, scaled by 1e6 — and every currency carries its ISO 4217 exponent, so JPY/KRW amounts are whole units and KWD/BHD amounts are thousandths. Conversion is exact rational arithmetic on `BigInt` (amount x rate(to) x 10^exp(to) over rate(from) x 10^exp(from)), rounded **once** at the end in a named mode (`half-up` default, `half-even`, `down`, `up`, all sign-symmetric); no float touches a converted amount. A merchant markup in basis points folds into the same rational before that single rounding, never as a second step. `POST /api/fx/quote { amountMinor, fromCurrency?, toCurrency, markupBps? }` returns the quote with its effective pair rate, markup, rate provenance (`ratesAsOf`), and expiry — at the expiry instant the quote is stale and must be re-quoted, not honored. Unknown currencies, missing rates, and non-integer amounts are refused by name (`UNKNOWN_CURRENCY`, `MISSING_RATE`, `INVALID_AMOUNT`).

A converted price breakdown reconciles: `convertBreakdown` converts the total directly and allocates it back across the signed components (subtotal, discount as a negative, tax, shipping) by largest remainder, so the displayed parts always sum exactly to the displayed total and each part sits within one minor unit of converting it directly.

Worked example (real output): the $68.61 order total quotes at EUR 63.12 (rate 0.92), JPY 10,257 (rate 149.5, zero-decimal), and KWD 21.132 (rate 0.308, three-decimal); with a 100 bps markup the EUR quote is 62.49 at an effective pair rate of 0.9108. Converting JPY 10,257 back returns exactly $68.61.

Honest boundary: the rate table is sample configuration with a stated `asOf`, not a live FX feed, and settlement still happens in the base currency — this is presentation/quote math, not multi-currency capture, and there is no rate-locking beyond the quote expiry.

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

Domain logic lives in framework-free modules under `lib/` (`auth.ts`, `checkout.ts`, `fulfillment.ts`, `pricing.ts`, `giftCards.ts`, `catalogSearch.ts`, `wishlist.ts`, `loyalty.ts`, `subscriptions.ts`, `fx.ts`, `store.ts`, `cart.ts`), so the security- and money-critical paths are unit-tested without booting Next.js. Route handlers under `app/api/` are thin adapters over those modules.

## Run it

```bash
npm install
npm test        # vitest: auth, checkout state machine, callback signatures, store, component
npm run build   # next build
npm run dev     # http://localhost:3000
```

Demo flow: register an account, add products to the cart, check out (order starts `PENDING`), click **Simulate PSP capture** (the demo stand-in that signs a callback exactly like the provider would and feeds it through the same verification path), then open **Orders** to see the `PAID` order, refund single units line by line, and watch the refund ledger and status move through `PARTIALLY_REFUNDED` to `REFUNDED`.

Set `PSP_WEBHOOK_SECRET` to change the callback signing secret (a demo default is used otherwise) and `CHECKOUT_DEMO_DATA` to move the JSON data file (default `./data/store.json`).

## Honest boundaries

- **Mock PSP only.** Capture/refund references are local identifiers; no payment provider is integrated and no funds move.
- **JSON file storage.** The store writes atomically (temp file + rename) but is single-process with no locking — a demo stand-in for a real database, not a production persistence layer.
- **Sessions are server-side rows** in the same JSON store (revocable on logout), not JWTs; there is no email verification, password reset, or OAuth.
- **Rate limiting is in-memory** per process, matching the single-process demo scope.
- **Inventory is single-process**: reservations are atomic within this process's store update; there is no cross-instance locking or database transaction behind them.

## Tests

`npm test` (167 tests) covers: password hashing and session lifecycle, registration validation, login rate-limit windows, server-side pricing, checkout idempotency, inventory reservations (atomic holds, TTL expiry at the exact instant, capture deduction, refund restock, late-capture rejection, and concurrent races for the last unit), callback signature rejection (tampered body, wrong secret, missing signature), duplicate-callback acknowledgement (including after a partial refund), promotions/tax/shipping pricing (percent and fixed codes, minimum-subtotal and expiry rejection, single-use redemption and expiry freeing the code, tax on the discounted subtotal, shipping tiers and the exact free-shipping threshold, largest-remainder line allocation, refund allocation against the breakdown with shipping kept or returned, and pre-pricing store migration), partial refunds (ledger-derived status, cumulative amount and per-line quantity caps, idempotent replay and key-reuse conflicts, mixed line/amount refunds, remainder settlement, integer-cent conservation, and pre-ledger store migration), refund transition guards, gift cards/store credit (fingerprint-only storage, balance lookup, partial and full-coverage checkout splits, expired/void/unknown refusal, stale-version double-spend guard, idempotent-replay single debit, expired-order release, proportional refund split back to card and payment card, and ledger-sum conservation), catalog search (tokenization and diacritic stripping, prefix matching with AND semantics, pinned name-over-description relevance, facet counts computed against the other facet, cursor traversal with no repeats or gaps under equal names, tampered-cursor rejection, stale-cursor naming on catalog/query change, page-size clamping, and the `/api/products` search surface), returns RMA workflow (request/approve/ship/inspect/settle chain with restock and scrap settlement, return-window exact-end boundary, returnable-quantity caps against the refund ledger and active-RMA claims with rejection releasing the claim, inspection-verdict settlement matching, create and settle idempotence, refused-settlement retry state, tracking-pair validation, owner isolation, and pre-returns store migration), order fulfillment (legal chain with tracking and timestamps, skip-level/repeat/backwards rejection, pre-capture and fully-refunded shipping guards, carrier/tracking validation, direct vs return-path refund flagging, and progress derivation), wishlists (price-at-save snapshots, duplicate-add idempotence, guest-to-account merge union with the earlier snapshot kept and the guest list cleared, price-drop flag recomputation for drop/equal/increase/unavailable, move-to-cart success plus out-of-stock/discontinued/removed refusals that keep the entry, and owner isolation with fail-closed unknown owners), subscriptions (month-end anchor clamping and restoration, trial conversion, prorated upgrades with declined-charge rollback, scheduled downgrades and call-off, dunning retry schedule with grace-exact exhaustion and due-date-anchored recovery, immediate vs period-end cancellation honoring paid-through, idempotent creation, owner isolation, and pre-subscription store migration), loyalty points (card-share-only earning with tier multipliers and once-per-order replay, FIFO-by-expiry redemption with lot allocations, minimum-redemption and overdraw naming, exact-instant expiry sweep, clawback order-lot priority and shortfall reporting, ledger/lot conservation, and pre-loyalty store migration), multi-currency FX (cross rates through the base, zero- and three-decimal ISO 4217 exponents, half-up/half-even/down/up tie rounding with sign symmetry, markup folded into the single rounding, quote pair-rate/provenance/expiry with the exact expiry instant stale, signed breakdown allocation summing exactly to the converted total, and the `/api/fx/quote` surface), JSON persistence round-trips, and storefront rendering/cart/wishlist interaction via React Testing Library.
