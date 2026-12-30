import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import { JsonStore } from "@/lib/store";
import {
  addOneMonthClamped,
  cancelSubscription,
  changePlan,
  createSubscription,
  listSubscriptions,
  processDueBilling,
} from "@/lib/subscriptions";

const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const store = new JsonStore(null);
  const registered = registerUser(store, "buyer@example.com", "password-123");
  if (!registered.ok) throw new Error("setup failed");
  return { store, userId: registered.user.id };
}

describe("subscription creation and cycles", () => {
  it("charges immediately without a trial and anchors the monthly cycle", () => {
    const { store, userId } = setup();
    const jan31 = new Date("2026-01-31T12:00:00.000Z");
    const created = createSubscription(store, userId, { planId: "pro", idempotencyKey: "s1" }, { now: jan31 });
    expect(created).toMatchObject({ ok: true, outcome: "created" });
    if (!created.ok) return;
    expect(created.subscription).toMatchObject({
      status: "active",
      anchorDay: 31,
      priceCents: 3000,
      totalPaidCents: 3000,
      entitlementActive: true,
      currentPeriodEnd: "2026-02-28T12:00:00.000Z", // clamped to month end
    });
    // Renewal restores the 31st anchor instead of drifting to the 28th.
    const renewed = processDueBilling(store, userId, created.subscription.id, {
      now: new Date("2026-02-28T12:00:00.000Z"),
    });
    if (!renewed.ok) throw new Error("renewal failed");
    expect(renewed.outcome).toBe("renewed");
    expect(renewed.subscription.currentPeriodStart).toBe("2026-02-28T12:00:00.000Z");
    expect(renewed.subscription.currentPeriodEnd).toBe("2026-03-31T12:00:00.000Z");
    expect(renewed.subscription.totalPaidCents).toBe(6000);
  });

  it("addOneMonthClamped handles leap years and year rollover", () => {
    expect(addOneMonthClamped(new Date("2028-01-31T00:00:00Z"), 31).toISOString()).toBe("2028-02-29T00:00:00.000Z");
    expect(addOneMonthClamped(new Date("2026-12-31T00:00:00Z"), 31).toISOString()).toBe("2027-01-31T00:00:00.000Z");
    expect(addOneMonthClamped(new Date("2026-03-31T00:00:00Z"), 31).toISOString()).toBe("2026-04-30T00:00:00.000Z");
  });

  it("trials convert to a paid cycle at trial end, not before", () => {
    const { store, userId } = setup();
    const t0 = new Date("2026-12-01T12:00:00.000Z");
    const created = createSubscription(
      store,
      userId,
      { planId: "basic", trialDays: 14, idempotencyKey: "s1" },
      { now: t0 },
    );
    if (!created.ok) throw new Error("create failed");
    expect(created.subscription).toMatchObject({ status: "trialing", totalPaidCents: 0, entitlementActive: true });
    expect(created.subscription.trialEndsAt).toBe("2026-12-15T12:00:00.000Z");
    expect(
      processDueBilling(store, userId, created.subscription.id, { now: new Date(t0.getTime() + 13 * DAY) }),
    ).toEqual({ ok: false, error: "NOT_DUE" });
    const converted = processDueBilling(store, userId, created.subscription.id, {
      now: new Date("2026-12-15T12:00:00.000Z"),
    });
    if (!converted.ok) throw new Error("conversion failed");
    expect(converted.subscription).toMatchObject({
      status: "active",
      anchorDay: 15,
      totalPaidCents: 1200,
      currentPeriodEnd: "2027-01-15T12:00:00.000Z",
    });
  });

  it("creation is idempotent and validates plan, trial, and user by name", () => {
    const { store, userId } = setup();
    const t0 = new Date("2026-12-01T12:00:00.000Z");
    const first = createSubscription(store, userId, { planId: "pro", idempotencyKey: "k" }, { now: t0 });
    const replay = createSubscription(store, userId, { planId: "pro", idempotencyKey: "k" }, { now: t0 });
    if (!first.ok || !replay.ok) throw new Error("create failed");
    expect(replay.outcome).toBe("replayed");
    expect(replay.subscription.id).toBe(first.subscription.id);
    expect(createSubscription(store, userId, { planId: "team", idempotencyKey: "k" }, { now: t0 })).toEqual({
      ok: false,
      error: "IDEMPOTENCY_KEY_REUSED",
    });
    expect(createSubscription(store, userId, { planId: "gold", idempotencyKey: "k2" }, { now: t0 })).toEqual({
      ok: false,
      error: "UNKNOWN_PLAN",
    });
    expect(
      createSubscription(store, userId, { planId: "pro", trialDays: 31, idempotencyKey: "k3" }, { now: t0 }),
    ).toEqual({ ok: false, error: "INVALID_TRIAL_DAYS" });
    expect(createSubscription(store, "usr_nope", { planId: "pro", idempotencyKey: "k4" }, { now: t0 })).toEqual({
      ok: false,
      error: "UNKNOWN_USER",
    });
    expect(listSubscriptions(store, userId, { now: t0 })).toMatchObject({ ok: true });
  });
});

describe("plan changes and proration", () => {
  it("upgrades immediately with a prorated charge for the remaining period", () => {
    const { store, userId } = setup();
    // Period Jan 1 -> Feb 1 (31 days) on basic (1200). Upgrade to pro
    // (3000) on Jan 16: 16 of 31 days remain, diff 1800 * 16/31 = 929.03.
    const created = createSubscription(
      store,
      userId,
      { planId: "basic", idempotencyKey: "s1" },
      { now: new Date("2026-01-01T12:00:00.000Z") },
    );
    if (!created.ok) throw new Error("create failed");
    const upgraded = changePlan(store, userId, created.subscription.id, "pro", {
      now: new Date("2026-01-16T12:00:00.000Z"),
    });
    if (!upgraded.ok) throw new Error("upgrade failed");
    expect(upgraded).toMatchObject({ outcome: "upgraded", prorationCents: 929 });
    expect(upgraded.subscription).toMatchObject({ planId: "pro", totalPaidCents: 1200 + 929 });
    expect(upgraded.subscription.ledger.at(-1)).toMatchObject({ kind: "PRORATION", amountCents: 929 });
    // Renewal then charges the full new price.
    const renewed = processDueBilling(store, userId, created.subscription.id, {
      now: new Date("2026-02-01T12:00:00.000Z"),
    });
    if (!renewed.ok) throw new Error("renewal failed");
    expect(renewed.subscription.totalPaidCents).toBe(1200 + 929 + 3000);
  });

  it("a failed proration charge keeps the old plan", () => {
    const { store, userId } = setup();
    const created = createSubscription(
      store,
      userId,
      { planId: "basic", idempotencyKey: "s1" },
      { now: new Date("2026-01-01T12:00:00.000Z") },
    );
    if (!created.ok) throw new Error("create failed");
    expect(
      changePlan(store, userId, created.subscription.id, "team", {
        now: new Date("2026-01-10T12:00:00.000Z"),
        chargeSucceeds: false,
      }),
    ).toEqual({ ok: false, error: "PAYMENT_FAILED" });
    const listed = listSubscriptions(store, userId, { now: new Date("2026-01-10T12:00:00.000Z") });
    if (!listed.ok) throw new Error("list failed");
    expect(listed.subscriptions[0]).toMatchObject({ planId: "basic", totalPaidCents: 1200 });
  });

  it("downgrades wait for the next cycle and can be called off", () => {
    const { store, userId } = setup();
    const created = createSubscription(
      store,
      userId,
      { planId: "team", idempotencyKey: "s1" },
      { now: new Date("2026-01-01T12:00:00.000Z") },
    );
    if (!created.ok) throw new Error("create failed");
    const scheduled = changePlan(store, userId, created.subscription.id, "basic", {
      now: new Date("2026-01-10T12:00:00.000Z"),
    });
    if (!scheduled.ok) throw new Error("downgrade failed");
    expect(scheduled).toMatchObject({ outcome: "downgrade_scheduled", prorationCents: 0 });
    expect(scheduled.subscription).toMatchObject({ planId: "team", pendingPlanId: "basic", totalPaidCents: 9000 });
    const cleared = changePlan(store, userId, created.subscription.id, "team", {
      now: new Date("2026-01-11T12:00:00.000Z"),
    });
    if (!cleared.ok) throw new Error("clear failed");
    expect(cleared).toMatchObject({ outcome: "pending_cleared" });
    expect(cleared.subscription.pendingPlanId).toBeNull();
    expect(changePlan(store, userId, created.subscription.id, "team", {})).toEqual({
      ok: false,
      error: "SAME_PLAN",
    });
    // Schedule again and let the cycle turn: renewal charges basic.
    changePlan(store, userId, created.subscription.id, "basic", { now: new Date("2026-01-12T12:00:00.000Z") });
    const renewed = processDueBilling(store, userId, created.subscription.id, {
      now: new Date("2026-02-01T12:00:00.000Z"),
    });
    if (!renewed.ok) throw new Error("renewal failed");
    expect(renewed.subscription).toMatchObject({ planId: "basic", pendingPlanId: null, totalPaidCents: 9000 + 1200 });
  });
});

describe("dunning", () => {
  it("failed renewal retries at +1/+3/+7 days and recovery bills from the due date", () => {
    const { store, userId } = setup();
    const created = createSubscription(
      store,
      userId,
      { planId: "pro", idempotencyKey: "s1" },
      { now: new Date("2026-01-01T12:00:00.000Z") },
    );
    if (!created.ok) throw new Error("create failed");
    const due = new Date("2026-02-01T12:00:00.000Z");
    const failed = processDueBilling(store, userId, created.subscription.id, { now: due, chargeSucceeds: false });
    if (!failed.ok) throw new Error("billing failed");
    expect(failed.outcome).toBe("past_due");
    expect(failed.subscription.dunning).toMatchObject({
      failedAmountCents: 3000,
      attempts: 1,
      nextRetryAt: "2026-02-02T12:00:00.000Z",
      graceEndsAt: "2026-02-08T12:00:00.000Z",
    });
    expect(failed.subscription.entitlementActive).toBe(true); // grace keeps access
    // Too early for the retry, and plan changes are refused while past due.
    expect(processDueBilling(store, userId, created.subscription.id, { now: due })).toEqual({
      ok: false,
      error: "NOT_DUE",
    });
    expect(changePlan(store, userId, created.subscription.id, "team", { now: due })).toMatchObject({
      ok: false,
      error: "INVALID_TRANSITION",
      from: "past_due",
    });
    const retryFail = processDueBilling(store, userId, created.subscription.id, {
      now: new Date("2026-02-02T12:00:00.000Z"),
      chargeSucceeds: false,
    });
    if (!retryFail.ok) throw new Error("retry failed");
    expect(retryFail.subscription.dunning).toMatchObject({ attempts: 2, nextRetryAt: "2026-02-04T12:00:00.000Z" });
    const recovered = processDueBilling(store, userId, created.subscription.id, {
      now: new Date("2026-02-04T12:00:00.000Z"),
    });
    if (!recovered.ok) throw new Error("recovery failed");
    expect(recovered.outcome).toBe("renewed");
    // New period starts at the original due date: grace days are not free.
    expect(recovered.subscription).toMatchObject({
      status: "active",
      dunning: null,
      currentPeriodStart: "2026-02-01T12:00:00.000Z",
      currentPeriodEnd: "2026-03-01T12:00:00.000Z",
      totalPaidCents: 6000,
    });
  });

  it("grace exhaustion cancels at the grace end, exactly", () => {
    const { store, userId } = setup();
    const created = createSubscription(
      store,
      userId,
      { planId: "basic", idempotencyKey: "s1" },
      { now: new Date("2026-01-01T12:00:00.000Z") },
    );
    if (!created.ok) throw new Error("create failed");
    const id = created.subscription.id;
    processDueBilling(store, userId, id, { now: new Date("2026-02-01T12:00:00.000Z"), chargeSucceeds: false });
    processDueBilling(store, userId, id, { now: new Date("2026-02-02T12:00:00.000Z"), chargeSucceeds: false });
    processDueBilling(store, userId, id, { now: new Date("2026-02-04T12:00:00.000Z"), chargeSucceeds: false });
    // One millisecond before grace end entitlement is still live.
    const before = listSubscriptions(store, userId, { now: new Date("2026-02-08T11:59:59.999Z") });
    if (!before.ok) throw new Error("list failed");
    expect(before.subscriptions[0].entitlementActive).toBe(true);
    const exhausted = processDueBilling(store, userId, id, {
      now: new Date("2026-02-08T12:00:00.000Z"),
      chargeSucceeds: false,
    });
    if (!exhausted.ok) throw new Error("billing failed");
    expect(exhausted.outcome).toBe("dunning_exhausted");
    expect(exhausted.subscription).toMatchObject({
      status: "canceled",
      entitlementEndsAt: "2026-02-08T12:00:00.000Z",
      entitlementActive: false,
      totalPaidCents: 1200,
    });
    expect(exhausted.subscription.ledger.at(-1)).toMatchObject({ kind: "DUNNING_EXHAUSTED" });
    expect(processDueBilling(store, userId, id, { now: new Date("2026-02-09T12:00:00.000Z") })).toMatchObject({
      ok: false,
      error: "INVALID_TRANSITION",
      from: "canceled",
    });
  });

  it("a declined first charge starts in dunning with grace-only entitlement", () => {
    const { store, userId } = setup();
    const created = createSubscription(
      store,
      userId,
      { planId: "pro", idempotencyKey: "s1" },
      { now: new Date("2026-01-01T12:00:00.000Z"), chargeSucceeds: false },
    );
    if (!created.ok) throw new Error("create failed");
    expect(created.subscription).toMatchObject({ status: "past_due", totalPaidCents: 0, entitlementActive: true });
    expect(created.subscription.dunning?.graceEndsAt).toBe("2026-01-08T12:00:00.000Z");
  });
});

describe("cancellation", () => {
  it("immediate cancel flips status now but honors the paid-through date", () => {
    const { store, userId } = setup();
    const created = createSubscription(
      store,
      userId,
      { planId: "pro", idempotencyKey: "s1" },
      { now: new Date("2026-01-01T12:00:00.000Z") },
    );
    if (!created.ok) throw new Error("create failed");
    const canceled = cancelSubscription(store, userId, created.subscription.id, "immediate", {
      now: new Date("2026-01-20T12:00:00.000Z"),
    });
    if (!canceled.ok) throw new Error("cancel failed");
    expect(canceled.subscription).toMatchObject({
      status: "canceled",
      entitlementEndsAt: "2026-02-01T12:00:00.000Z",
      entitlementActive: true,
      nextBillingAt: null,
    });
    const after = listSubscriptions(store, userId, { now: new Date("2026-02-01T12:00:00.000Z") });
    if (!after.ok) throw new Error("list failed");
    expect(after.subscriptions[0].entitlementActive).toBe(false);
    expect(cancelSubscription(store, userId, created.subscription.id, "immediate", {})).toMatchObject({
      ok: false,
      error: "INVALID_TRANSITION",
      from: "canceled",
    });
  });

  it("period-end cancel stays live, then closes instead of renewing", () => {
    const { store, userId } = setup();
    const created = createSubscription(
      store,
      userId,
      { planId: "basic", idempotencyKey: "s1" },
      { now: new Date("2026-01-01T12:00:00.000Z") },
    );
    if (!created.ok) throw new Error("create failed");
    const id = created.subscription.id;
    const scheduled = cancelSubscription(store, userId, id, "period_end", {
      now: new Date("2026-01-20T12:00:00.000Z"),
    });
    if (!scheduled.ok) throw new Error("cancel failed");
    expect(scheduled).toMatchObject({ outcome: "cancel_scheduled" });
    expect(scheduled.subscription).toMatchObject({ status: "active", cancelAtPeriodEnd: true });
    const again = cancelSubscription(store, userId, id, "period_end", { now: new Date("2026-01-21T12:00:00.000Z") });
    if (!again.ok) throw new Error("cancel failed");
    expect(again.outcome).toBe("already_scheduled");
    const closed = processDueBilling(store, userId, id, { now: new Date("2026-02-01T12:00:00.000Z") });
    if (!closed.ok) throw new Error("billing failed");
    expect(closed.outcome).toBe("canceled");
    expect(closed.subscription).toMatchObject({
      status: "canceled",
      entitlementEndsAt: "2026-02-01T12:00:00.000Z",
      totalPaidCents: 1200, // no renewal charge
    });
  });

  it("owner isolation and pre-subscription store migration", () => {
    const { store, userId } = setup();
    const other = registerUser(store, "other@example.com", "password-123");
    if (!other.ok) throw new Error("setup failed");
    const created = createSubscription(store, userId, { planId: "pro", idempotencyKey: "s1" }, {});
    if (!created.ok) throw new Error("create failed");
    expect(cancelSubscription(store, other.user.id, created.subscription.id, "immediate", {})).toEqual({
      ok: false,
      error: "SUBSCRIPTION_NOT_OWNED",
    });
    expect(processDueBilling(store, userId, "sub_nope", {})).toEqual({ ok: false, error: "UNKNOWN_SUBSCRIPTION" });

    const dir = mkdtempSync(path.join(tmpdir(), "checkout-demo-"));
    const file = path.join(dir, "store.json");
    writeFileSync(file, JSON.stringify({ users: [], sessions: [], orders: [], giftCards: [], inventory: {} }));
    const migrated = new JsonStore(file);
    expect(migrated.read().subscriptions).toEqual([]);
  });
});
