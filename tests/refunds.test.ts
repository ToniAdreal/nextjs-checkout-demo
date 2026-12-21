import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import {
  applyPspCallback,
  createCheckout,
  createRefund,
  inventorySnapshot,
  refundableCents,
  refundedCents,
  refundedQuantity,
  refundOrder,
  signCallback,
} from "@/lib/checkout";
import { JsonStore } from "@/lib/store";
import type { Order } from "@/lib/types";

const SECRET = "test-psp-secret";
const T0 = new Date("2026-12-21T12:00:00.000Z");

// 3 mugs (1899) + 2 sticker packs (499) = 6695 cents.
const TOTAL = 1899 * 3 + 499 * 2;

function setup() {
  const store = new JsonStore(null);
  const registered = registerUser(store, "buyer@example.com", "password-123");
  if (!registered.ok) throw new Error("setup failed");
  return { store, userId: registered.user.id };
}

function paidOrder(store: JsonStore, userId: string): Order {
  const created = createCheckout(
    store,
    userId,
    [
      { productId: "sku-mug", quantity: 3 },
      { productId: "sku-sticker-pack", quantity: 2 },
    ],
    "refund-setup",
    T0,
  );
  if (!created.ok) throw new Error("setup failed");
  const body = JSON.stringify({ orderId: created.order.id, event: "capture.succeeded", captureRef: "cap_1" });
  const captured = applyPspCallback(store, body, signCallback(body, SECRET), SECRET, T0);
  if (!captured.ok) throw new Error("setup failed");
  return captured.order;
}

function onHand(store: JsonStore, productId: string): number {
  return inventorySnapshot(store, T0).find((l) => l.productId === productId)!.onHand;
}

describe("partial refunds", () => {
  it("records a line refund in the ledger, derives PARTIALLY_REFUNDED, and restocks the returned unit", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    expect(onHand(store, "sku-mug")).toBe(9); // 12 - 3 captured

    const result = createRefund(
      store,
      userId,
      order.id,
      { kind: "lines", lines: [{ productId: "sku-mug", quantity: 1 }], reason: "RETURN", idempotencyKey: "rf-1" },
      T0,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.replayed).toBe(false);
    expect(result.order.status).toBe("PARTIALLY_REFUNDED");
    expect(result.refund.amountCents).toBe(1899);
    expect(result.refund.lines).toEqual([{ productId: "sku-mug", quantity: 1, amountCents: 1899 }]);
    expect(result.refund.reason).toBe("RETURN");
    expect(result.refund.refundRef).toMatch(/^re_/);
    expect(result.refund.idempotencyKey).toBe("rf-1");
    expect(result.refund.createdAt).toBe(T0.toISOString());
    expect(result.order.refundRef).toBe(result.refund.refundRef);
    expect(refundedCents(result.order)).toBe(1899);
    expect(refundableCents(result.order)).toBe(TOTAL - 1899);
    expect(refundedQuantity(result.order, "sku-mug")).toBe(1);
    expect(onHand(store, "sku-mug")).toBe(10); // returned unit restocked
  });

  it("a second partial refund that reaches the captured total lands REFUNDED and closes the order", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    createRefund(
      store,
      userId,
      order.id,
      { kind: "lines", lines: [{ productId: "sku-mug", quantity: 1 }], reason: "RETURN", idempotencyKey: "rf-2a" },
      T0,
    );
    const completing = createRefund(
      store,
      userId,
      order.id,
      {
        kind: "lines",
        lines: [
          { productId: "sku-mug", quantity: 2 },
          { productId: "sku-sticker-pack", quantity: 2 },
        ],
        reason: "RETURN",
        idempotencyKey: "rf-2b",
      },
      T0,
    );
    expect(completing.ok).toBe(true);
    if (!completing.ok) return;
    expect(completing.order.status).toBe("REFUNDED");
    expect(refundedCents(completing.order)).toBe(TOTAL);
    expect(refundableCents(completing.order)).toBe(0);
    expect(completing.order.refunds).toHaveLength(2);
    expect(onHand(store, "sku-mug")).toBe(12);
    expect(onHand(store, "sku-sticker-pack")).toBe(100);

    // The terminal state refuses further refunds in both forms.
    expect(
      createRefund(
        store,
        userId,
        order.id,
        { kind: "amount", amountCents: 1, reason: "OTHER", idempotencyKey: "rf-2c" },
        T0,
      ),
    ).toEqual({ ok: false, error: "INVALID_TRANSITION" });
    expect(refundOrder(store, userId, order.id, T0)).toEqual({ ok: false, error: "INVALID_TRANSITION" });
  });

  it("enforces the cumulative amount cap across amount refunds, with the refundable remainder named", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    const first = createRefund(
      store,
      userId,
      order.id,
      { kind: "amount", amountCents: 6000, reason: "PRICE_ADJUSTMENT", idempotencyKey: "rf-3a" },
      T0,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.order.status).toBe("PARTIALLY_REFUNDED");
    expect(first.refund.lines).toEqual([]); // amount-only: no goods returned
    expect(onHand(store, "sku-mug")).toBe(9); // nothing restocked

    expect(
      createRefund(
        store,
        userId,
        order.id,
        { kind: "amount", amountCents: 1000, reason: "OTHER", idempotencyKey: "rf-3b" },
        T0,
      ),
    ).toEqual({ ok: false, error: "EXCEEDS_REFUNDABLE", requestedCents: 1000, refundableCents: TOTAL - 6000 });

    const completing = createRefund(
      store,
      userId,
      order.id,
      { kind: "amount", amountCents: TOTAL - 6000, reason: "OTHER", idempotencyKey: "rf-3c" },
      T0,
    );
    expect(completing.ok).toBe(true);
    if (!completing.ok) return;
    expect(completing.order.status).toBe("REFUNDED");
    expect(refundedCents(completing.order)).toBe(TOTAL);
  });

  it("enforces per-line quantity caps cumulatively and merges duplicate request lines first", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);

    // Duplicates merge before the cap check: 2 + 2 against 3 bought.
    expect(
      createRefund(
        store,
        userId,
        order.id,
        {
          kind: "lines",
          lines: [
            { productId: "sku-mug", quantity: 2 },
            { productId: "sku-mug", quantity: 2 },
          ],
          reason: "RETURN",
          idempotencyKey: "rf-4a",
        },
        T0,
      ),
    ).toEqual({
      ok: false,
      error: "EXCEEDS_LINE_QUANTITY",
      productId: "sku-mug",
      requested: 4,
      refundableQuantity: 3,
    });

    const ok = createRefund(
      store,
      userId,
      order.id,
      { kind: "lines", lines: [{ productId: "sku-mug", quantity: 2 }], reason: "DAMAGED", idempotencyKey: "rf-4b" },
      T0,
    );
    expect(ok.ok).toBe(true);
    expect(
      createRefund(
        store,
        userId,
        order.id,
        { kind: "lines", lines: [{ productId: "sku-mug", quantity: 2 }], reason: "RETURN", idempotencyKey: "rf-4c" },
        T0,
      ),
    ).toEqual({
      ok: false,
      error: "EXCEEDS_LINE_QUANTITY",
      productId: "sku-mug",
      requested: 2,
      refundableQuantity: 1,
    });
    expect(onHand(store, "sku-mug")).toBe(11); // only the accepted refund restocked
  });

  it("replays the same idempotency key without double-refunding or double-restocking", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    const input = {
      kind: "lines",
      lines: [{ productId: "sku-mug", quantity: 1 }],
      reason: "RETURN",
      idempotencyKey: "rf-5",
    } as const;
    const first = createRefund(store, userId, order.id, input, T0);
    const replay = createRefund(store, userId, order.id, input, T0);
    expect(first.ok && replay.ok).toBe(true);
    if (!first.ok || !replay.ok) return;
    expect(replay.replayed).toBe(true);
    expect(replay.refund.id).toBe(first.refund.id);
    expect(replay.order.refunds).toHaveLength(1);
    expect(onHand(store, "sku-mug")).toBe(10);

    // Same key, different request: a conflict, not a replay.
    expect(
      createRefund(
        store,
        userId,
        order.id,
        { kind: "amount", amountCents: 1899, reason: "RETURN", idempotencyKey: "rf-5" },
        T0,
      ),
    ).toEqual({ ok: false, error: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("still replays the completing refund after the order is REFUNDED", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    const input = { kind: "amount", amountCents: TOTAL, reason: "DUPLICATE_CHARGE", idempotencyKey: "rf-6" } as const;
    const first = createRefund(store, userId, order.id, input, T0);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.order.status).toBe("REFUNDED");
    const replay = createRefund(store, userId, order.id, input, T0);
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.replayed).toBe(true);
    expect(replay.order.refunds).toHaveLength(1);
  });

  it("mixes amount and line refunds under one cumulative cap", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    createRefund(
      store,
      userId,
      order.id,
      { kind: "amount", amountCents: 5000, reason: "PRICE_ADJUSTMENT", idempotencyKey: "rf-7a" },
      T0,
    );
    // A mug (1899) no longer fits the 1695 still refundable.
    expect(
      createRefund(
        store,
        userId,
        order.id,
        { kind: "lines", lines: [{ productId: "sku-mug", quantity: 1 }], reason: "RETURN", idempotencyKey: "rf-7b" },
        T0,
      ),
    ).toEqual({ ok: false, error: "EXCEEDS_REFUNDABLE", requestedCents: 1899, refundableCents: TOTAL - 5000 });
    // A sticker pack (499) does.
    const ok = createRefund(
      store,
      userId,
      order.id,
      {
        kind: "lines",
        lines: [{ productId: "sku-sticker-pack", quantity: 1 }],
        reason: "RETURN",
        idempotencyKey: "rf-7c",
      },
      T0,
    );
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(refundedCents(ok.order)).toBe(5499);
    expect(refundedQuantity(ok.order, "sku-sticker-pack")).toBe(1);
    expect(onHand(store, "sku-sticker-pack")).toBe(99); // 100 - 2 captured + 1 returned
  });

  it("refundOrder settles the remainder after partials and restocks what is still out", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    createRefund(
      store,
      userId,
      order.id,
      { kind: "lines", lines: [{ productId: "sku-mug", quantity: 1 }], reason: "RETURN", idempotencyKey: "rf-8a" },
      T0,
    );
    const settled = refundOrder(store, userId, order.id, T0);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.order.status).toBe("REFUNDED");
    expect(settled.refund.amountCents).toBe(TOTAL - 1899);
    expect(settled.refund.lines.reduce((s, l) => s + l.amountCents, 0)).toBe(TOTAL - 1899);
    expect(onHand(store, "sku-mug")).toBe(12);
    expect(onHand(store, "sku-sticker-pack")).toBe(100);
  });

  it("refundOrder after an amount-only partial allocates the remaining cents across remaining lines", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    createRefund(
      store,
      userId,
      order.id,
      { kind: "amount", amountCents: 1000, reason: "PRICE_ADJUSTMENT", idempotencyKey: "rf-9a" },
      T0,
    );
    const settled = refundOrder(store, userId, order.id, T0);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.refund.amountCents).toBe(TOTAL - 1000);
    // Line amounts are allocated in order and still sum to the entry amount:
    // the remaining 5695 cents fill the mug line (full value 5697) first,
    // leaving the returned sticker packs at 0 — their money already went
    // out in the earlier amount-only refund.
    expect(settled.refund.lines).toEqual([
      { productId: "sku-mug", quantity: 3, amountCents: TOTAL - 1000 },
      { productId: "sku-sticker-pack", quantity: 2, amountCents: 0 },
    ]);
    expect(refundedCents(settled.order)).toBe(TOTAL);
    expect(onHand(store, "sku-mug")).toBe(12); // all units came back with the settlement
  });

  it("conserves integer cents across a sequence of partial refunds", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    const steps = [
      { kind: "amount", amountCents: 1, reason: "OTHER", idempotencyKey: "rf-10a" },
      { kind: "lines", lines: [{ productId: "sku-sticker-pack", quantity: 1 }], reason: "RETURN", idempotencyKey: "rf-10b" },
      { kind: "amount", amountCents: 1234, reason: "PRICE_ADJUSTMENT", idempotencyKey: "rf-10c" },
    ] as const;
    for (const step of steps) {
      const result = createRefund(store, userId, order.id, step, T0);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(refundedCents(result.order) + refundableCents(result.order)).toBe(TOTAL);
      if (step.kind === "lines") {
        expect(result.refund.lines.reduce((s, l) => s + l.amountCents, 0)).toBe(result.refund.amountCents);
      }
    }
    const settled = refundOrder(store, userId, order.id, T0);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.order.refunds.reduce((s, r) => s + r.amountCents, 0)).toBe(TOTAL);
  });

  it("rejects refunds on unpaid orders and malformed requests with named errors", () => {
    const { store, userId } = setup();
    const pending = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "rf-11-pending", T0);
    if (!pending.ok) throw new Error("setup failed");
    expect(
      createRefund(
        store,
        userId,
        pending.order.id,
        { kind: "amount", amountCents: 100, reason: "OTHER", idempotencyKey: "rf-11a" },
        T0,
      ),
    ).toEqual({ ok: false, error: "INVALID_TRANSITION" });

    const order = paidOrder(store, userId);
    expect(
      createRefund(store, userId, "ord_missing", { kind: "amount", amountCents: 1, reason: "OTHER", idempotencyKey: "k" }, T0),
    ).toEqual({ ok: false, error: "UNKNOWN_ORDER" });
    expect(
      createRefund(store, "usr_other", order.id, { kind: "amount", amountCents: 1, reason: "OTHER", idempotencyKey: "k" }, T0),
    ).toEqual({ ok: false, error: "NOT_OWNED" });
    expect(
      createRefund(store, userId, order.id, { kind: "amount", amountCents: 1, reason: "OTHER", idempotencyKey: "" }, T0),
    ).toEqual({ ok: false, error: "MISSING_IDEMPOTENCY_KEY" });
    expect(
      createRefund(
        store,
        userId,
        order.id,
        { kind: "amount", amountCents: 1, reason: "WHATEVER" as never, idempotencyKey: "rf-11b" },
        T0,
      ),
    ).toEqual({ ok: false, error: "INVALID_REASON" });
    expect(
      createRefund(store, userId, order.id, { kind: "amount", amountCents: 0, reason: "OTHER", idempotencyKey: "rf-11c" }, T0),
    ).toEqual({ ok: false, error: "INVALID_AMOUNT" });
    expect(
      createRefund(
        store,
        userId,
        order.id,
        { kind: "amount", amountCents: 10.5, reason: "OTHER", idempotencyKey: "rf-11d" },
        T0,
      ),
    ).toEqual({ ok: false, error: "INVALID_AMOUNT" });
    expect(
      createRefund(store, userId, order.id, { kind: "lines", lines: [], reason: "RETURN", idempotencyKey: "rf-11e" }, T0),
    ).toEqual({ ok: false, error: "EMPTY_REFUND" });
    expect(
      createRefund(
        store,
        userId,
        order.id,
        { kind: "lines", lines: [{ productId: "sku-backpack", quantity: 1 }], reason: "RETURN", idempotencyKey: "rf-11f" },
        T0,
      ),
    ).toEqual({ ok: false, error: "UNKNOWN_LINE" });
    expect(
      createRefund(
        store,
        userId,
        order.id,
        { kind: "lines", lines: [{ productId: "sku-mug", quantity: 0 }], reason: "RETURN", idempotencyKey: "rf-11g" },
        T0,
      ),
    ).toEqual({ ok: false, error: "INVALID_QUANTITY" });
    // None of the rejected requests touched the ledger or the stock.
    const [stored] = store.read().orders.filter((o) => o.id === order.id);
    expect(stored.refunds).toHaveLength(0);
    expect(stored.status).toBe("PAID");
    expect(onHand(store, "sku-mug")).toBe(9);
  });

  it("acknowledges a duplicate capture callback after a partial refund without re-applying", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    createRefund(
      store,
      userId,
      order.id,
      { kind: "amount", amountCents: 100, reason: "OTHER", idempotencyKey: "rf-12" },
      T0,
    );
    const body = JSON.stringify({ orderId: order.id, event: "capture.succeeded", captureRef: "cap_1" });
    const dup = applyPspCallback(store, body, signCallback(body, SECRET), SECRET, T0);
    expect(dup.ok).toBe(true);
    if (!dup.ok) return;
    expect(dup.applied).toBe(false);
    expect(dup.order.status).toBe("PARTIALLY_REFUNDED");
    expect(onHand(store, "sku-mug")).toBe(9); // no double deduction
  });

  it("synthesizes a ledger entry for pre-ledger REFUNDED orders on store load", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "checkout-demo-legacy-"));
    const file = path.join(dir, "store.json");
    writeFileSync(
      file,
      JSON.stringify({
        users: [],
        sessions: [],
        orders: [
          {
            id: "ord_legacy",
            userId: "usr_legacy",
            lines: [{ productId: "sku-mug", name: "Enamel Mug", unitPriceCents: 1899, quantity: 2 }],
            totalCents: 3798,
            status: "REFUNDED",
            idempotencyKey: "legacy-checkout",
            captureRef: "cap_old",
            refundRef: "re_old",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-02T00:00:00.000Z",
          },
        ],
        inventory: { "sku-mug": 12 },
      }),
    );
    const store = new JsonStore(file);
    const [order] = store.read().orders;
    expect(order.refunds).toHaveLength(1);
    expect(order.refunds[0].amountCents).toBe(3798);
    expect(order.refunds[0].refundRef).toBe("re_old");
    expect(refundableCents(order)).toBe(0);
    expect(refundedQuantity(order, "sku-mug")).toBe(2);
  });
});
