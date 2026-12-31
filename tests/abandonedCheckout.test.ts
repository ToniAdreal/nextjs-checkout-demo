import { describe, expect, it } from "vitest";
import {
  DEFAULT_RECOVERY_POLICY,
  captureCheckoutSession,
  findDuplicateSession,
  funnelStats,
  issueRecoveryToken,
  markConverted,
  recordReminderClick,
  redeemRecovery,
  sweepSessions,
  touchCheckoutSession,
  verifyRecoveryToken,
  type CheckoutSessionSnapshot,
  type RecoveryPolicy,
  type RecoveryResult,
} from "@/lib/abandonedCheckout";
import type { Product } from "@/lib/types";
import { POST as sweepRoute } from "@/app/api/abandoned-checkout/sweep/route";

const T0 = new Date("2026-12-31T10:00:00.000Z");
const SECRET = "test-recovery-secret";
const minutes = (base: Date, n: number) => new Date(base.getTime() + n * 60_000);

function must<T>(result: RecoveryResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.error}`);
  return result.value;
}

function capture(overrides: Partial<Parameters<typeof captureCheckoutSession>[0]> = {}, at = T0) {
  return must(
    captureCheckoutSession(
      {
        id: "sess-1",
        email: "  Shopper@Example.com ",
        stage: "checkout",
        lines: [
          { productId: "sku-notebook", quantity: 2, priceAtCaptureCents: 1299 },
          { productId: "sku-mug", quantity: 1, priceAtCaptureCents: 1899 },
        ],
        ...overrides,
      },
      at,
    ),
  );
}

describe("captureCheckoutSession", () => {
  it("normalizes email, merges duplicate lines, and recomputes the subtotal", () => {
    const session = capture({
      lines: [
        { productId: "sku-notebook", quantity: 1, priceAtCaptureCents: 1299 },
        { productId: "sku-notebook", quantity: 1, priceAtCaptureCents: 1299 },
        { productId: "sku-mug", quantity: 1, priceAtCaptureCents: 1899 },
      ],
    });
    expect(session.email).toBe("shopper@example.com");
    expect(session.lines).toHaveLength(2);
    expect(session.subtotalCents).toBe(4497);
    expect(session.status).toBe("active");
  });

  it("refuses empty carts, bad lines, price conflicts, and junk email by name", () => {
    expect(captureCheckoutSession({ id: "s", stage: "cart", lines: [] }, T0)).toEqual({
      ok: false,
      error: "EMPTY_CART",
    });
    expect(
      captureCheckoutSession(
        { id: "s", stage: "cart", lines: [{ productId: "a", quantity: 0, priceAtCaptureCents: 100 }] },
        T0,
      ),
    ).toEqual({ ok: false, error: "INVALID_LINE" });
    expect(
      captureCheckoutSession(
        {
          id: "s",
          stage: "cart",
          lines: [
            { productId: "a", quantity: 1, priceAtCaptureCents: 100 },
            { productId: "a", quantity: 1, priceAtCaptureCents: 200 },
          ],
        },
        T0,
      ),
    ).toEqual({ ok: false, error: "PRICE_CONFLICT" });
    expect(
      captureCheckoutSession(
        { id: "s", email: "not-an-email", stage: "cart", lines: [{ productId: "a", quantity: 1, priceAtCaptureCents: 100 }] },
        T0,
      ),
    ).toEqual({ ok: false, error: "INVALID_EMAIL" });
  });

  it("finds a live duplicate session for the same email and cart, ignoring line order", () => {
    const existing = capture();
    const duplicate = findDuplicateSession([existing], "SHOPPER@example.com", [
      { productId: "sku-mug", quantity: 1, priceAtCaptureCents: 1899 },
      { productId: "sku-notebook", quantity: 2, priceAtCaptureCents: 1299 },
    ]);
    expect(duplicate?.id).toBe("sess-1");
    const converted = { ...existing, status: "converted" as const };
    expect(findDuplicateSession([converted], existing.email, existing.lines)).toBeNull();
  });
});

describe("sweepSessions reminder ladder", () => {
  it("marks abandonment at the idle boundary and sends step 0 when due, idempotently", () => {
    const session = capture();
    const early = sweepSessions([session], minutes(T0, 29));
    expect(early.decisions[0]).toMatchObject({ action: "skip", reason: "STILL_ACTIVE" });
    expect(early.sessions[0].status).toBe("active");

    const idle = sweepSessions([session], minutes(T0, 30));
    expect(idle.sessions[0].status).toBe("abandoned");
    expect(idle.sessions[0].abandonedAt).toBe(minutes(T0, 30).toISOString());
    expect(idle.decisions[0]).toMatchObject({
      action: "skip",
      reason: "NOT_DUE",
      nextDueAt: minutes(T0, 60).toISOString(),
    });

    const due = sweepSessions([session], minutes(T0, 60));
    expect(due.dueReminders).toHaveLength(1);
    expect(due.dueReminders[0]).toMatchObject({
      sessionId: "sess-1",
      step: 0,
      incentiveBps: 0,
      idempotencyKey: "sess-1:step:0",
    });
    // Input untouched; replaying the sweep at the same instant sends nothing.
    expect(session.reminders).toHaveLength(0);
    const replay = sweepSessions(due.sessions, minutes(T0, 60));
    expect(replay.dueReminders).toHaveLength(0);
    expect(replay.sessions[0].reminders).toHaveLength(1);
  });

  it("escalates incentives across the ladder, then reports exhaustion", () => {
    let sessions = sweepSessions([capture()], minutes(T0, 60)).sessions;
    const day1 = sweepSessions(sessions, minutes(T0, 24 * 60));
    expect(day1.dueReminders[0]).toMatchObject({ step: 1, incentiveBps: 500 });
    sessions = day1.sessions;
    const day3 = sweepSessions(sessions, minutes(T0, 72 * 60));
    expect(day3.dueReminders[0]).toMatchObject({ step: 2, incentiveBps: 1000 });
    const after = sweepSessions(day3.sessions, minutes(T0, 96 * 60));
    expect(after.decisions[0]).toMatchObject({ action: "skip", reason: "LADDER_EXHAUSTED" });
  });

  it("caps a step incentive at the policy maximum", () => {
    const policy: RecoveryPolicy = {
      ...DEFAULT_RECOVERY_POLICY,
      steps: [{ afterMinutes: 60, incentiveBps: 2500 }],
    };
    const result = sweepSessions([capture()], minutes(T0, 60), policy);
    expect(result.dueReminders[0].incentiveBps).toBe(1000);
  });

  it("defers sends inside quiet hours until the window ends", () => {
    const policy: RecoveryPolicy = {
      ...DEFAULT_RECOVERY_POLICY,
      quietHours: { startHourUtc: 22, endHourUtc: 7 },
    };
    const evening = capture({}, new Date("2026-12-31T20:00:00.000Z"));
    const night = sweepSessions([evening], new Date("2026-12-31T23:00:00.000Z"), policy);
    expect(night.decisions[0]).toMatchObject({
      action: "skip",
      reason: "QUIET_HOURS",
      nextDueAt: "2027-01-01T07:00:00.000Z",
    });
    const morning = sweepSessions(night.sessions, new Date("2027-01-01T07:00:00.000Z"), policy);
    expect(morning.dueReminders).toHaveLength(1);
  });

  it("enforces the per-email cooldown across sessions, oldest cart first", () => {
    const older = capture({ id: "sess-old" }, T0);
    const newer = capture(
      { id: "sess-new", lines: [{ productId: "sku-backpack", quantity: 1, priceAtCaptureCents: 8900 }] },
      minutes(T0, 10),
    );
    const result = sweepSessions([newer, older], minutes(T0, 90));
    expect(result.dueReminders.map((d) => d.sessionId)).toEqual(["sess-old"]);
    const blocked = result.decisions.find((d) => d.sessionId === "sess-new");
    expect(blocked).toMatchObject({
      action: "skip",
      reason: "COOLDOWN",
      nextDueAt: minutes(T0, 90 + 12 * 60).toISOString(),
    });
  });

  it("expires sessions past the TTL instead of reminding them", () => {
    const result = sweepSessions([capture()], minutes(T0, 15 * 24 * 60));
    expect(result.decisions[0]).toMatchObject({ action: "expire", reason: "SESSION_TTL" });
    expect(result.sessions[0].status).toBe("expired");
  });
});

describe("sweepSessions suppressions", () => {
  it("skips guests and below-minimum carts with named reasons", () => {
    const guest = capture({ id: "guest", email: null });
    const small = capture({
      id: "small",
      email: "small@example.com",
      lines: [{ productId: "sku-sticker-pack", quantity: 1, priceAtCaptureCents: 499 }],
    });
    const result = sweepSessions([guest, small], minutes(T0, 120));
    expect(result.dueReminders).toHaveLength(0);
    expect(result.decisions.find((d) => d.sessionId === "guest")?.reason).toBe("NO_EMAIL");
    expect(result.decisions.find((d) => d.sessionId === "small")?.reason).toBe("BELOW_MINIMUM");
    // Both still count as abandoned in the funnel.
    expect(result.sessions.every((s) => s.status === "abandoned")).toBe(true);
  });

  it("suppresses opted-out shoppers and shoppers who already purchased", () => {
    const optedOut = capture({ id: "opted" });
    const result = sweepSessions([optedOut], minutes(T0, 120), DEFAULT_RECOVERY_POLICY, {
      optedOutEmails: ["Shopper@Example.com"],
    });
    expect(result.decisions[0]).toMatchObject({ action: "suppress", reason: "OPTED_OUT" });
    expect(result.sessions[0].status).toBe("suppressed");

    const abandoned = capture({ id: "abandoned" });
    const purchased: CheckoutSessionSnapshot = {
      ...capture({ id: "bought" }, minutes(T0, 30)),
      status: "converted",
      convertedOrderId: "ord-1",
      convertedAt: minutes(T0, 45).toISOString(),
      convertedRevenueCents: 4497,
    };
    const second = sweepSessions([abandoned, purchased], minutes(T0, 120));
    expect(second.decisions.find((d) => d.sessionId === "abandoned")).toMatchObject({
      action: "suppress",
      reason: "ALREADY_PURCHASED",
    });
  });

  it("touch reactivates an abandoned session and refuses terminal ones", () => {
    const abandoned = sweepSessions([capture()], minutes(T0, 60)).sessions[0];
    const touched = must(touchCheckoutSession(abandoned, minutes(T0, 90), "payment"));
    expect(touched.status).toBe("active");
    expect(touched.stage).toBe("payment");
    expect(touched.lastActivityAt).toBe(minutes(T0, 90).toISOString());
    const converted = { ...abandoned, status: "converted" as const };
    expect(touchCheckoutSession(converted, minutes(T0, 90))).toEqual({
      ok: false,
      error: "INVALID_TRANSITION",
    });
  });
});

describe("recovery tokens and cart restoration", () => {
  const catalog: Product[] = [
    { id: "sku-notebook", name: "Field Notebook", description: "", category: "stationery", priceCents: 1399, stock: 5 },
    { id: "sku-mug", name: "Enamel Mug", description: "", category: "kitchen", priceCents: 1899, stock: 3, discontinued: true },
    { id: "sku-backpack", name: "Day Backpack", description: "", category: "bags", priceCents: 8900, stock: 0 },
    { id: "sku-sticker-pack", name: "Sticker Pack", description: "", category: "stationery", priceCents: 449, stock: 2 },
  ];

  function abandonedWithReminder(): CheckoutSessionSnapshot {
    const session = capture({
      lines: [
        { productId: "sku-notebook", quantity: 2, priceAtCaptureCents: 1299 },
        { productId: "sku-mug", quantity: 1, priceAtCaptureCents: 1899 },
        { productId: "sku-backpack", quantity: 1, priceAtCaptureCents: 8900 },
        { productId: "sku-sticker-pack", quantity: 3, priceAtCaptureCents: 499 },
      ],
    });
    return {
      ...session,
      status: "abandoned",
      abandonedAt: minutes(T0, 30).toISOString(),
      reminders: [
        {
          step: 1,
          sentAt: minutes(T0, 24 * 60).toISOString(),
          idempotencyKey: "sess-1:step:1",
          incentiveBps: 500,
          clickedAt: null,
        },
      ],
    };
  }

  it("issues and verifies tokens; tampering and exact expiry are refused", () => {
    const session = abandonedWithReminder();
    const token = must(issueRecoveryToken(session, SECRET, T0, 60));
    expect(must(verifyRecoveryToken(token, SECRET, minutes(T0, 59)))).toMatchObject({
      sid: "sess-1",
      email: "shopper@example.com",
    });
    expect(verifyRecoveryToken(token, SECRET, minutes(T0, 60))).toEqual({
      ok: false,
      error: "TOKEN_EXPIRED",
    });
    const [payload, signature] = token.split(".");
    expect(verifyRecoveryToken(`${payload}.${signature}x`, SECRET, T0)).toEqual({
      ok: false,
      error: "TOKEN_BAD_SIGNATURE",
    });
    expect(verifyRecoveryToken("not-a-token", SECRET, T0)).toEqual({
      ok: false,
      error: "TOKEN_MALFORMED",
    });
    expect(issueRecoveryToken(capture({ email: null }), SECRET, T0, 60)).toEqual({
      ok: false,
      error: "NO_EMAIL",
    });
  });

  it("restores against the current catalog: drops, caps, flags price moves, merges", () => {
    const session = abandonedWithReminder();
    const token = must(issueRecoveryToken(session, SECRET, T0, 7 * 24 * 60));
    const otherToken = must(issueRecoveryToken(session, SECRET, T0, 8 * 24 * 60));
    const report = must(
      redeemRecovery(session, token, SECRET, catalog, minutes(T0, 25 * 60), [
        { productId: "sku-sticker-pack", quantity: 1 },
      ]),
    );
    expect(report.session.status).toBe("recovered");
    expect(report.dropped).toEqual([
      { productId: "sku-mug", reason: "DISCONTINUED" },
      { productId: "sku-backpack", reason: "OUT_OF_STOCK" },
    ]);
    // Sticker stock is 2 and one is already in the cart, so only 1 of 3 restores.
    expect(report.capped).toEqual([{ productId: "sku-sticker-pack", requested: 3, granted: 1 }]);
    expect(report.cart).toEqual([
      { productId: "sku-sticker-pack", quantity: 2 },
      { productId: "sku-notebook", quantity: 2 },
    ]);
    expect(report.restored).toContainEqual({
      productId: "sku-notebook",
      quantity: 2,
      priceAtCaptureCents: 1299,
      currentPriceCents: 1399,
      priceDeltaCents: 100,
    });
    // 2 x 1399 + 1 x 449 = 3247; 5% incentive half-up = 162.
    expect(report.restoredSubtotalCents).toBe(3247);
    expect(report.incentiveBps).toBe(500);
    expect(report.incentiveCents).toBe(162);
    expect(report.replayed).toBe(false);

    const replay = must(
      redeemRecovery(report.session, token, SECRET, catalog, minutes(T0, 26 * 60), [
        { productId: "sku-sticker-pack", quantity: 1 },
      ]),
    );
    expect(replay.replayed).toBe(true);
    expect(replay.cart).toEqual(report.cart);
    expect(redeemRecovery(report.session, otherToken, SECRET, catalog, minutes(T0, 26 * 60))).toEqual({
      ok: false,
      error: "ALREADY_RECOVERED",
    });
  });

  it("refuses a token minted for a different session", () => {
    const session = abandonedWithReminder();
    const stranger = { ...capture({ id: "sess-2", email: "other@example.com" }), status: "abandoned" as const };
    const token = must(issueRecoveryToken(stranger, SECRET, T0, 60));
    expect(redeemRecovery(session, token, SECRET, catalog, T0)).toEqual({
      ok: false,
      error: "TOKEN_SESSION_MISMATCH",
    });
  });
});

describe("clicks, conversion attribution, and funnel stats", () => {
  function reminded(): CheckoutSessionSnapshot {
    const session = sweepSessions([capture()], minutes(T0, 60)).sessions[0];
    return session;
  }

  it("records clicks idempotently and attributes in-window conversions", () => {
    const session = reminded();
    const clicked = must(recordReminderClick(session, "sess-1:step:0", minutes(T0, 120)));
    const clickedAgain = must(recordReminderClick(clicked, "sess-1:step:0", minutes(T0, 180)));
    expect(clickedAgain.reminders[0].clickedAt).toBe(minutes(T0, 120).toISOString());
    expect(recordReminderClick(session, "sess-1:step:9", T0)).toEqual({
      ok: false,
      error: "UNKNOWN_REMINDER",
    });

    const converted = must(
      markConverted(clicked, { orderId: "ord-9", revenueCents: 4497 }, minutes(T0, 120 + 72 * 60)),
    );
    expect(converted).toMatchObject({
      status: "converted",
      attributed: true,
      attributedStep: 0,
      convertedRevenueCents: 4497,
    });
    // Same order replays; a different order is refused.
    expect(must(markConverted(converted, { orderId: "ord-9", revenueCents: 4497 }, minutes(T0, 200)))).toEqual(
      converted,
    );
    expect(markConverted(converted, { orderId: "ord-10", revenueCents: 100 }, minutes(T0, 200))).toEqual({
      ok: false,
      error: "ALREADY_CONVERTED",
    });
  });

  it("does not attribute conversions outside the window", () => {
    const session = reminded();
    const converted = must(
      markConverted(session, { orderId: "ord-late", revenueCents: 4497 }, minutes(T0, 60 + 72 * 60 + 1)),
    );
    expect(converted.attributed).toBe(false);
    expect(converted.attributedStep).toBeNull();
    expect(markConverted(session, { orderId: "ord-x", revenueCents: -1 }, T0)).toEqual({
      ok: false,
      error: "INVALID_ORDER",
    });
  });

  it("rolls the funnel up in integer basis points with per-step rows", () => {
    const base = capture();
    const reminder = (step: number, clicked: boolean) => ({
      step,
      sentAt: minutes(T0, 60).toISOString(),
      idempotencyKey: `x:step:${step}`,
      incentiveBps: 0,
      clickedAt: clicked ? minutes(T0, 90).toISOString() : null,
    });
    const sessions: CheckoutSessionSnapshot[] = [
      {
        ...base,
        id: "a",
        status: "converted",
        abandonedAt: minutes(T0, 30).toISOString(),
        reminders: [reminder(0, true)],
        convertedOrderId: "ord-a",
        convertedAt: minutes(T0, 120).toISOString(),
        convertedRevenueCents: 4497,
        attributed: true,
        attributedStep: 0,
      },
      {
        ...base,
        id: "b",
        status: "abandoned",
        abandonedAt: minutes(T0, 30).toISOString(),
        reminders: [reminder(0, true), reminder(1, false)],
      },
      { ...base, id: "c" },
      {
        ...base,
        id: "d",
        status: "recovered",
        abandonedAt: minutes(T0, 30).toISOString(),
        recoveredAt: minutes(T0, 100).toISOString(),
        reminders: [reminder(0, false)],
      },
    ];
    const stats = funnelStats(sessions);
    expect(stats).toMatchObject({
      totalSessions: 4,
      abandonedSessions: 3,
      recoveredSessions: 1,
      convertedSessions: 1,
      attributedConversions: 1,
      recoveredRevenueCents: 4497,
      remindersSent: 4,
      reminderClicks: 2,
      abandonmentRateBps: 7500,
      recoveryRateBps: 3333,
      clickRateBps: 5000,
      revenuePerReminderCents: 1124,
    });
    expect(stats.byStep).toEqual([
      { step: 0, sent: 3, clicks: 2, attributedConversions: 1 },
      { step: 1, sent: 1, clicks: 0, attributedConversions: 0 },
    ]);
  });
});

describe("POST /api/abandoned-checkout/sweep", () => {
  it("runs a sweep over posted snapshots and returns decisions plus funnel", async () => {
    const session = capture();
    const res = await sweepRoute(
      new Request("http://localhost/api/abandoned-checkout/sweep", {
        method: "POST",
        body: JSON.stringify({ sessions: [session], now: minutes(T0, 61).toISOString() }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      dueReminders: unknown[];
      funnel: { totalSessions: number; remindersSent: number };
    };
    expect(body.ok).toBe(true);
    expect(body.dueReminders).toHaveLength(1);
    expect(body.funnel).toMatchObject({ totalSessions: 1, remindersSent: 1 });
  });

  it("rejects a missing sessions array", async () => {
    const res = await sweepRoute(
      new Request("http://localhost/api/abandoned-checkout/sweep", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(400);
  });
});
