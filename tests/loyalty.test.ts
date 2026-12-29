import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import { applyPspCallback, createCheckout, signCallback } from "@/lib/checkout";
import { issueGiftCard } from "@/lib/giftCards";
import {
  clawbackPoints,
  earnPointsForOrder,
  getLoyaltyAccount,
  grantPoints,
  redeemPoints,
  tierForLifetime,
} from "@/lib/loyalty";
import { JsonStore } from "@/lib/store";
import type { Order } from "@/lib/types";

const SECRET = "test-psp-secret";
const T0 = new Date("2026-12-29T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const store = new JsonStore(null);
  const registered = registerUser(store, "buyer@example.com", "password-123");
  if (!registered.ok) throw new Error("setup failed");
  return { store, userId: registered.user.id };
}

function paidOrder(store: JsonStore, userId: string, key: string, giftCardCode?: string): Order {
  const checkout = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], key, T0, { giftCardCode });
  if (!checkout.ok) throw new Error(`checkout failed: ${checkout.error}`);
  const body = JSON.stringify({ orderId: checkout.order.id, event: "capture.succeeded", captureRef: "cap_1" });
  const captured = applyPspCallback(store, body, signCallback(body, SECRET), SECRET, T0);
  if (!captured.ok) throw new Error("capture failed");
  return captured.order;
}

describe("loyalty earn from orders", () => {
  it("earns 1 point per whole card-charged dollar with a 365-day lot expiry", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId, "ord-1"); // 2 mugs = 3798 cents
    const earned = earnPointsForOrder(store, userId, order.id, { now: T0 });
    expect(earned).toMatchObject({ ok: true, outcome: "earned", points: 37, tier: "bronze" });
    if (!earned.ok) return;
    expect(earned.account.availablePoints).toBe(37);
    expect(earned.account.lots).toHaveLength(1);
    expect(earned.account.lots[0]).toMatchObject({ sourceOrderId: order.id, pointsGranted: 37, pointsRemaining: 37 });
    expect(Date.parse(earned.account.lots[0].expiresAt) - T0.getTime()).toBe(365 * DAY);
  });

  it("earning twice for the same order replays the original grant", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId, "ord-1");
    earnPointsForOrder(store, userId, order.id, { now: T0 });
    const again = earnPointsForOrder(store, userId, order.id, { now: new Date(T0.getTime() + DAY) });
    expect(again).toMatchObject({ ok: true, outcome: "replayed", points: 37 });
    if (again.ok) expect(again.account.availablePoints).toBe(37);
  });

  it("refuses pending, foreign, and unknown orders and unknown users by name", () => {
    const { store, userId } = setup();
    const other = registerUser(store, "other@example.com", "password-123");
    if (!other.ok) throw new Error("setup failed");
    const pending = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "ord-p", T0);
    if (!pending.ok) throw new Error("checkout failed");
    expect(earnPointsForOrder(store, userId, pending.order.id, { now: T0 })).toEqual({ ok: false, error: "ORDER_NOT_PAID" });
    const paid = paidOrder(store, userId, "ord-1");
    expect(earnPointsForOrder(store, other.user.id, paid.id, { now: T0 })).toEqual({ ok: false, error: "ORDER_NOT_OWNED" });
    expect(earnPointsForOrder(store, userId, "ord_nope", { now: T0 })).toEqual({ ok: false, error: "UNKNOWN_ORDER" });
    expect(getLoyaltyAccount(store, "usr_nope1234", { now: T0 })).toEqual({ ok: false, error: "UNKNOWN_USER" });
  });

  it("the gift-card share earns nothing; a fully gift-funded order earns zero", () => {
    const { store, userId } = setup();
    const code = "GC-AAAAA-BBBBB-CCCCC-DDDDD";
    const issued = issueGiftCard(store, { amountCents: 2000, code }, T0);
    if (!issued.ok) throw new Error("issue failed");
    const partial = paidOrder(store, userId, "ord-g1", code); // card share 1798 -> 17 points
    expect(earnPointsForOrder(store, userId, partial.id, { now: T0 })).toMatchObject({ ok: true, points: 17 });

    const fullCode = "GC-EEEEE-FFFFF-GGGGG-HHHHH";
    const issuedFull = issueGiftCard(store, { amountCents: 10000, code: fullCode }, T0);
    if (!issuedFull.ok) throw new Error("issue failed");
    const full = paidOrder(store, userId, "ord-g2", fullCode);
    expect(earnPointsForOrder(store, userId, full.id, { now: T0 })).toEqual({ ok: false, error: "NO_POINTS_EARNED" });
  });

  it("tier multiplier applies from lifetime earned before the grant, floored", () => {
    const { store, userId } = setup();
    grantPoints(store, userId, { points: 500, idempotencyKey: "seed-silver" }, { now: T0 });
    const order = paidOrder(store, userId, "ord-1"); // base 37, silver 1.25x -> floor(46.25) = 46
    const earned = earnPointsForOrder(store, userId, order.id, { now: T0 });
    expect(earned).toMatchObject({ ok: true, points: 46, tier: "silver" });
    expect(tierForLifetime(0)).toBe("bronze");
    expect(tierForLifetime(499)).toBe("bronze");
    expect(tierForLifetime(500)).toBe("silver");
    expect(tierForLifetime(2000)).toBe("gold");
  });
});

describe("loyalty redeem and expiry", () => {
  it("redeems FIFO by expiry and records lot allocations and discount value", () => {
    const { store, userId } = setup();
    // Later-expiring lot granted first; FIFO must still spend the sooner expiry first.
    grantPoints(store, userId, { points: 200, idempotencyKey: "g-late" }, { now: T0, expiryDays: 300 });
    grantPoints(store, userId, { points: 200, idempotencyKey: "g-soon" }, { now: T0, expiryDays: 30 });
    const redeemed = redeemPoints(store, userId, { points: 250, idempotencyKey: "r-1" }, { now: T0 });
    expect(redeemed).toMatchObject({ ok: true, outcome: "redeemed", points: 250, discountCents: 250 });
    if (!redeemed.ok) return;
    expect(redeemed.account.availablePoints).toBe(150);
    expect(redeemed.entry.allocations.map((a) => a.points)).toEqual([200, 50]);
    const remaining = redeemed.account.lots.filter((l) => l.pointsRemaining > 0);
    expect(remaining).toHaveLength(1);
    expect(Date.parse(remaining[0].expiresAt) - T0.getTime()).toBe(300 * DAY);
  });

  it("redeem replay is idempotent and key reuse for another amount conflicts", () => {
    const { store, userId } = setup();
    grantPoints(store, userId, { points: 300, idempotencyKey: "g-1" }, { now: T0 });
    redeemPoints(store, userId, { points: 100, idempotencyKey: "r-1" }, { now: T0 });
    const replay = redeemPoints(store, userId, { points: 100, idempotencyKey: "r-1" }, { now: T0 });
    expect(replay).toMatchObject({ ok: true, outcome: "replayed", discountCents: 100 });
    if (replay.ok) expect(replay.account.availablePoints).toBe(200);
    expect(redeemPoints(store, userId, { points: 150, idempotencyKey: "r-1" }, { now: T0 })).toEqual({
      ok: false,
      error: "IDEMPOTENCY_KEY_REUSED",
    });
  });

  it("enforces the 100-point minimum and names the available balance on overdraw", () => {
    const { store, userId } = setup();
    grantPoints(store, userId, { points: 120, idempotencyKey: "g-1" }, { now: T0 });
    expect(redeemPoints(store, userId, { points: 99, idempotencyKey: "r-min" }, { now: T0 })).toEqual({
      ok: false,
      error: "BELOW_MINIMUM_REDEEM",
    });
    expect(redeemPoints(store, userId, { points: 121, idempotencyKey: "r-over" }, { now: T0 })).toEqual({
      ok: false,
      error: "INSUFFICIENT_POINTS",
      availablePoints: 120,
    });
    expect(redeemPoints(store, userId, { points: 100.5, idempotencyKey: "r-frac" }, { now: T0 })).toEqual({
      ok: false,
      error: "INVALID_POINTS",
    });
  });

  it("points expire at the exact expiry instant and cannot be redeemed after", () => {
    const { store, userId } = setup();
    grantPoints(store, userId, { points: 150, idempotencyKey: "g-1" }, { now: T0, expiryDays: 10 });
    const justBefore = new Date(T0.getTime() + 10 * DAY - 1);
    const before = getLoyaltyAccount(store, userId, { now: justBefore });
    expect(before.ok && before.account.availablePoints).toBe(150);
    const atExpiry = new Date(T0.getTime() + 10 * DAY);
    expect(redeemPoints(store, userId, { points: 100, idempotencyKey: "r-late" }, { now: atExpiry })).toEqual({
      ok: false,
      error: "INSUFFICIENT_POINTS",
      availablePoints: 0,
    });
    const after = getLoyaltyAccount(store, userId, { now: atExpiry });
    expect(after.ok && after.account.lifetimeExpired).toBe(150);
    // Sweeping again at the same clock records no second expiry.
    const again = getLoyaltyAccount(store, userId, { now: atExpiry });
    expect(again.ok && again.account.ledger.filter((e) => e.kind === "EXPIRE")).toHaveLength(1);
  });

  it("reports expiring-soon points and next-tier distance", () => {
    const { store, userId } = setup();
    grantPoints(store, userId, { points: 400, idempotencyKey: "g-1" }, { now: T0, expiryDays: 20 });
    grantPoints(store, userId, { points: 50, idempotencyKey: "g-2" }, { now: T0, expiryDays: 200 });
    const view = getLoyaltyAccount(store, userId, { now: T0 });
    expect(view.ok && view.account.expiringSoonPoints).toBe(400);
    expect(view.ok && view.account.tier).toBe("bronze");
    expect(view.ok && view.account.nextTier).toEqual({ tier: "silver", pointsNeeded: 50 });
  });
});

describe("loyalty clawback and conservation", () => {
  it("clawback consumes the refunded order's lots first", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId, "ord-1");
    earnPointsForOrder(store, userId, order.id, { now: T0 }); // 37 from the order
    grantPoints(store, userId, { points: 100, idempotencyKey: "g-1" }, { now: T0, expiryDays: 10 });
    const clawed = clawbackPoints(store, userId, { points: 37, orderId: order.id, idempotencyKey: "c-1" }, { now: T0 });
    expect(clawed).toMatchObject({ ok: true, clawedPoints: 37, shortfallPoints: 0 });
    if (!clawed.ok) return;
    // The sooner-expiring manual grant is untouched; the order lot is drained.
    const orderLot = clawed.account.lots.find((l) => l.sourceOrderId === order.id);
    expect(orderLot?.pointsRemaining).toBe(0);
    expect(clawed.account.availablePoints).toBe(100);
  });

  it("clawback shortfall is reported and the balance never goes negative", () => {
    const { store, userId } = setup();
    grantPoints(store, userId, { points: 150, idempotencyKey: "g-1" }, { now: T0 });
    redeemPoints(store, userId, { points: 100, idempotencyKey: "r-1" }, { now: T0 });
    const clawed = clawbackPoints(store, userId, { points: 120, idempotencyKey: "c-1" }, { now: T0 });
    expect(clawed).toMatchObject({ ok: true, clawedPoints: 50, shortfallPoints: 70 });
    if (clawed.ok) expect(clawed.account.availablePoints).toBe(0);
    const replay = clawbackPoints(store, userId, { points: 120, idempotencyKey: "c-1" }, { now: T0 });
    expect(replay).toMatchObject({ ok: true, outcome: "replayed", clawedPoints: 50, shortfallPoints: 70 });
  });

  it("ledger entries sum to the balance and lots reconcile after mixed activity", () => {
    const { store, userId } = setup();
    grantPoints(store, userId, { points: 300, idempotencyKey: "g-1" }, { now: T0, expiryDays: 5 });
    grantPoints(store, userId, { points: 200, idempotencyKey: "g-2" }, { now: T0, expiryDays: 90 });
    redeemPoints(store, userId, { points: 120, idempotencyKey: "r-1" }, { now: T0 });
    clawbackPoints(store, userId, { points: 30, idempotencyKey: "c-1" }, { now: T0 });
    const later = new Date(T0.getTime() + 6 * DAY); // first lot's remainder expires
    const view = getLoyaltyAccount(store, userId, { now: later });
    if (!view.ok) throw new Error("view failed");
    const ledgerSum = view.account.ledger.reduce((sum, e) => sum + e.points, 0);
    const lotSum = view.account.lots.reduce((sum, l) => sum + l.pointsRemaining, 0);
    expect(ledgerSum).toBe(view.account.availablePoints);
    expect(lotSum).toBe(view.account.availablePoints);
    expect(view.account.availablePoints).toBe(200);
    expect(view.account.ledger.at(-1)?.balanceAfter).toBe(200);
  });

  it("owner isolation: another account's points are never touched", () => {
    const { store, userId } = setup();
    const other = registerUser(store, "other@example.com", "password-123");
    if (!other.ok) throw new Error("setup failed");
    grantPoints(store, userId, { points: 200, idempotencyKey: "g-1" }, { now: T0 });
    expect(redeemPoints(store, other.user.id, { points: 100, idempotencyKey: "r-1" }, { now: T0 })).toEqual({
      ok: false,
      error: "INSUFFICIENT_POINTS",
      availablePoints: 0,
    });
    const mine = getLoyaltyAccount(store, userId, { now: T0 });
    expect(mine.ok && mine.account.availablePoints).toBe(200);
  });

  it("pre-loyalty store files load with an empty loyalty map", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "checkout-demo-loyalty-"));
    const file = path.join(dir, "store.json");
    writeFileSync(file, JSON.stringify({ users: [], sessions: [], orders: [], giftCards: [], inventory: {} }));
    const store = new JsonStore(file);
    expect(store.read().loyalty).toEqual({});
  });
});
