import { randomBytes } from "node:crypto";
import type { JsonStore } from "./store";
import type {
  BillingLedgerEntry,
  StoreData,
  Subscription,
  SubscriptionPlanId,
  SubscriptionStatus,
} from "./types";

/**
 * Subscription recurring billing with dunning and proration, demo scope.
 *
 * - Plans are monthly, priced in integer cents. The billing anchor is a
 *   day-of-month clamped to month end for short months and restored
 *   afterwards: a Jan 31 anchor renews Feb 28, then Mar 31 — the anchor
 *   never drifts to the 28th.
 * - State machine: `trialing -> active`, `active -> past_due` when a
 *   renewal charge fails, `past_due -> active` when a dunning retry
 *   succeeds, and any live state `-> canceled`. Illegal moves (billing a
 *   canceled subscription, changing plan while past due, cancelling
 *   twice) are refused by name as INVALID_TRANSITION with from/to.
 * - Plan changes: an upgrade takes effect immediately and charges the
 *   prorated price difference for the remainder of the current period
 *   (integer cents, half-up); if that charge fails the old plan stays.
 *   A downgrade is scheduled (`pendingPlanId`) and takes effect at the
 *   next cycle — no refund of the current period. During a trial an
 *   upgrade is free (nothing has been paid yet) and a downgrade still
 *   waits for the first paid cycle.
 * - Dunning: a failed renewal keeps entitlement through a 7-day grace
 *   period measured from the due date (late processing never extends
 *   it), with retries at due+1d, due+3d, and due+7d. A retry that
 *   succeeds starts the new period at the original due date, so grace
 *   days are not free. If the grace-end retry fails the subscription is
 *   canceled and entitlement ends at the grace end, named
 *   DUNNING_EXHAUSTED on the ledger.
 * - Cancellation has two modes: `immediate` flips the status now but
 *   entitlement runs to the paid-through date; `period_end` keeps the
 *   subscription live and cancels it when the period closes instead of
 *   renewing. Either way the already-paid period is honored.
 * - Charges go through an injected outcome (`chargeSucceeds`, default
 *   true) standing in for the mock PSP; no real money moves and there
 *   is no invoice/tax handling. Creation is idempotent on its key.
 */

export const SUBSCRIPTION_PLANS: Record<SubscriptionPlanId, { name: string; priceCents: number }> = {
  basic: { name: "Basic", priceCents: 1_200 },
  pro: { name: "Pro", priceCents: 3_000 },
  team: { name: "Team", priceCents: 9_000 },
};

export const MAX_TRIAL_DAYS = 30;
export const DUNNING_GRACE_DAYS = 7;
/** Retry offsets from the due date, in days; the last one is the grace end. */
export const DUNNING_RETRY_OFFSET_DAYS: readonly number[] = [1, 3, 7];

const DAY_MS = 24 * 60 * 60 * 1000;

export type SubscriptionError =
  | "UNKNOWN_USER"
  | "UNKNOWN_PLAN"
  | "UNKNOWN_SUBSCRIPTION"
  | "SUBSCRIPTION_NOT_OWNED"
  | "INVALID_TRIAL_DAYS"
  | "SAME_PLAN"
  | "PAYMENT_FAILED"
  | "NOT_DUE"
  | "INVALID_TRANSITION"
  | "MISSING_IDEMPOTENCY_KEY"
  | "IDEMPOTENCY_KEY_REUSED";

export interface SubscriptionOptions {
  now?: Date;
  /** Mock-PSP charge outcome for any charge this call attempts (default true). */
  chargeSucceeds?: boolean;
}

export interface SubscriptionView extends Subscription {
  planName: string;
  priceCents: number;
  pendingPriceCents: number | null;
  /** Whether entitlement is live at the read instant. */
  entitlementActive: boolean;
  /** Next instant a billing action falls due, or null when canceled. */
  nextBillingAt: string | null;
  /** Sum of successful CHARGE / PRORATION ledger entries, integer cents. */
  totalPaidCents: number;
}

type Result<T> =
  | ({ ok: true } & T)
  | { ok: false; error: SubscriptionError; from?: SubscriptionStatus; to?: string };

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function isPlanId(value: unknown): value is SubscriptionPlanId {
  return value === "basic" || value === "pro" || value === "team";
}

/** Add one calendar month, clamping the day to `anchorDay` / month end (UTC). */
export function addOneMonthClamped(from: Date, anchorDay: number): Date {
  const year = from.getUTCFullYear();
  const month = from.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      month,
      Math.min(anchorDay, lastDay),
      from.getUTCHours(),
      from.getUTCMinutes(),
      from.getUTCSeconds(),
      from.getUTCMilliseconds(),
    ),
  );
}

function appendLedger(
  sub: Subscription,
  kind: BillingLedgerEntry["kind"],
  amountCents: number,
  now: Date,
  period: { start: Date; end: Date } | null = null,
): void {
  sub.ledger.push({
    id: newId("bill"),
    kind,
    amountCents,
    planId: sub.planId,
    periodStart: period ? period.start.toISOString() : null,
    periodEnd: period ? period.end.toISOString() : null,
    createdAt: now.toISOString(),
  });
  sub.updatedAt = now.toISOString();
}

function view(sub: Subscription, now: Date): SubscriptionView {
  const t = now.getTime();
  let entitlementActive: boolean;
  if (sub.status === "canceled") {
    entitlementActive = sub.entitlementEndsAt !== null && t < Date.parse(sub.entitlementEndsAt);
  } else if (sub.status === "past_due") {
    entitlementActive = sub.dunning !== null && t < Date.parse(sub.dunning.graceEndsAt);
  } else {
    entitlementActive = sub.paidThrough !== null && t < Date.parse(sub.paidThrough);
  }
  const nextBillingAt =
    sub.status === "canceled"
      ? null
      : sub.status === "past_due"
        ? (sub.dunning?.nextRetryAt ?? null)
        : sub.currentPeriodEnd;
  return {
    ...sub,
    ledger: [...sub.ledger],
    dunning: sub.dunning ? { ...sub.dunning } : null,
    planName: SUBSCRIPTION_PLANS[sub.planId].name,
    priceCents: SUBSCRIPTION_PLANS[sub.planId].priceCents,
    pendingPriceCents: sub.pendingPlanId ? SUBSCRIPTION_PLANS[sub.pendingPlanId].priceCents : null,
    entitlementActive,
    nextBillingAt,
    totalPaidCents: sub.ledger
      .filter((e) => e.kind === "CHARGE" || e.kind === "PRORATION")
      .reduce((sum, e) => sum + e.amountCents, 0),
  };
}

function findOwned(
  data: StoreData,
  userId: string,
  subscriptionId: string,
): { sub: Subscription } | { error: SubscriptionError } {
  if (!data.users.some((u) => u.id === userId)) return { error: "UNKNOWN_USER" };
  const sub = data.subscriptions.find((s) => s.id === subscriptionId);
  if (!sub) return { error: "UNKNOWN_SUBSCRIPTION" };
  if (sub.userId !== userId) return { error: "SUBSCRIPTION_NOT_OWNED" };
  return { sub };
}

/** Start a failed-renewal dunning cycle anchored at the due date. */
function enterPastDue(sub: Subscription, dueDate: Date, amountCents: number, now: Date): void {
  sub.status = "past_due";
  sub.dunning = {
    failedAmountCents: amountCents,
    attempts: 1,
    nextRetryAt: new Date(dueDate.getTime() + DUNNING_RETRY_OFFSET_DAYS[0] * DAY_MS).toISOString(),
    graceEndsAt: new Date(dueDate.getTime() + DUNNING_GRACE_DAYS * DAY_MS).toISOString(),
  };
  appendLedger(sub, "CHARGE_FAILED", amountCents, now);
}

/** Apply a successful renewal charge for the period starting at `dueDate`. */
function applyRenewal(sub: Subscription, dueDate: Date, now: Date): void {
  if (sub.pendingPlanId) {
    sub.planId = sub.pendingPlanId;
    sub.pendingPlanId = null;
  }
  const periodEnd = addOneMonthClamped(dueDate, sub.anchorDay);
  sub.status = "active";
  sub.dunning = null;
  sub.trialEndsAt = null;
  sub.currentPeriodStart = dueDate.toISOString();
  sub.currentPeriodEnd = periodEnd.toISOString();
  sub.paidThrough = periodEnd.toISOString();
  appendLedger(sub, "CHARGE", SUBSCRIPTION_PLANS[sub.planId].priceCents, now, {
    start: dueDate,
    end: periodEnd,
  });
}

export function createSubscription(
  store: JsonStore,
  userId: string,
  input: { planId: string; trialDays?: number; idempotencyKey: string },
  options: SubscriptionOptions = {},
): Result<{ outcome: "created" | "replayed"; subscription: SubscriptionView }> {
  const now = options.now ?? new Date();
  const chargeSucceeds = options.chargeSucceeds ?? true;
  const trialDays = input.trialDays ?? 0;
  if (!input.idempotencyKey?.trim()) return { ok: false, error: "MISSING_IDEMPOTENCY_KEY" };
  if (!isPlanId(input.planId)) return { ok: false, error: "UNKNOWN_PLAN" };
  if (!Number.isInteger(trialDays) || trialDays < 0 || trialDays > MAX_TRIAL_DAYS) {
    return { ok: false, error: "INVALID_TRIAL_DAYS" };
  }
  const planId = input.planId;
  const fingerprint = JSON.stringify({ planId, trialDays });
  return store.update((data) => {
    if (!data.users.some((u) => u.id === userId)) return { ok: false as const, error: "UNKNOWN_USER" as const };
    const existing = data.subscriptions.find((s) => s.userId === userId && s.idempotencyKey === input.idempotencyKey);
    if (existing) {
      if (existing.requestFingerprint !== fingerprint) {
        return { ok: false as const, error: "IDEMPOTENCY_KEY_REUSED" as const };
      }
      return { ok: true as const, outcome: "replayed" as const, subscription: view(existing, now) };
    }
    const trialEnds = trialDays > 0 ? new Date(now.getTime() + trialDays * DAY_MS) : null;
    const anchorSource = trialEnds ?? now;
    const sub: Subscription = {
      id: newId("sub"),
      userId,
      planId,
      pendingPlanId: null,
      status: trialEnds ? "trialing" : "active",
      anchorDay: anchorSource.getUTCDate(),
      currentPeriodStart: now.toISOString(),
      currentPeriodEnd: (trialEnds ?? addOneMonthClamped(now, now.getUTCDate())).toISOString(),
      trialEndsAt: trialEnds ? trialEnds.toISOString() : null,
      paidThrough: trialEnds ? trialEnds.toISOString() : null,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      entitlementEndsAt: null,
      dunning: null,
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: fingerprint,
      ledger: [],
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    data.subscriptions.push(sub);
    if (trialEnds) {
      appendLedger(sub, "TRIAL_START", 0, now, { start: now, end: trialEnds });
    } else if (chargeSucceeds) {
      const periodEnd = new Date(sub.currentPeriodEnd);
      sub.paidThrough = sub.currentPeriodEnd;
      appendLedger(sub, "CHARGE", SUBSCRIPTION_PLANS[planId].priceCents, now, { start: now, end: periodEnd });
    } else {
      // First charge failed: the period is due immediately, dunning runs
      // from creation and entitlement is the grace window only.
      sub.currentPeriodEnd = now.toISOString();
      enterPastDue(sub, now, SUBSCRIPTION_PLANS[planId].priceCents, now);
    }
    return { ok: true as const, outcome: "created" as const, subscription: view(sub, now) };
  });
}

/**
 * Run whatever billing action is due at `now`: trial conversion, renewal,
 * a dunning retry, or the period-end cancellation. Nothing due is the
 * named NOT_DUE; a canceled subscription is INVALID_TRANSITION.
 */
export function processDueBilling(
  store: JsonStore,
  userId: string,
  subscriptionId: string,
  options: SubscriptionOptions = {},
): Result<{ outcome: "renewed" | "past_due" | "canceled" | "dunning_exhausted"; subscription: SubscriptionView }> {
  const now = options.now ?? new Date();
  const chargeSucceeds = options.chargeSucceeds ?? true;
  return store.update((data) => {
    const found = findOwned(data, userId, subscriptionId);
    if ("error" in found) return { ok: false as const, error: found.error };
    const sub = found.sub;
    if (sub.status === "canceled") {
      return { ok: false as const, error: "INVALID_TRANSITION" as const, from: sub.status, to: "billing" };
    }
    if (sub.status === "past_due" && sub.dunning) {
      if (now.getTime() < Date.parse(sub.dunning.nextRetryAt)) {
        return { ok: false as const, error: "NOT_DUE" as const };
      }
      const dueDate = new Date(Date.parse(sub.dunning.graceEndsAt) - DUNNING_GRACE_DAYS * DAY_MS);
      if (chargeSucceeds) {
        applyRenewal(sub, dueDate, now);
        return { ok: true as const, outcome: "renewed" as const, subscription: view(sub, now) };
      }
      sub.dunning.attempts += 1;
      appendLedger(sub, "CHARGE_FAILED", sub.dunning.failedAmountCents, now);
      if (now.getTime() >= Date.parse(sub.dunning.graceEndsAt)) {
        sub.status = "canceled";
        sub.canceledAt = now.toISOString();
        sub.entitlementEndsAt = sub.dunning.graceEndsAt;
        sub.dunning = null;
        appendLedger(sub, "DUNNING_EXHAUSTED", 0, now);
        return { ok: true as const, outcome: "dunning_exhausted" as const, subscription: view(sub, now) };
      }
      const nextOffset = DUNNING_RETRY_OFFSET_DAYS.find(
        (d) => dueDate.getTime() + d * DAY_MS > now.getTime(),
      );
      sub.dunning.nextRetryAt = new Date(
        dueDate.getTime() + (nextOffset ?? DUNNING_GRACE_DAYS) * DAY_MS,
      ).toISOString();
      return { ok: true as const, outcome: "past_due" as const, subscription: view(sub, now) };
    }
    // trialing or active: due at the current period end.
    const dueDate = new Date(sub.currentPeriodEnd);
    if (now.getTime() < dueDate.getTime()) return { ok: false as const, error: "NOT_DUE" as const };
    if (sub.cancelAtPeriodEnd) {
      sub.status = "canceled";
      sub.canceledAt = now.toISOString();
      sub.entitlementEndsAt = sub.currentPeriodEnd;
      appendLedger(sub, "CANCEL", 0, now);
      return { ok: true as const, outcome: "canceled" as const, subscription: view(sub, now) };
    }
    const effectivePlan = sub.pendingPlanId ?? sub.planId;
    if (!chargeSucceeds) {
      enterPastDue(sub, dueDate, SUBSCRIPTION_PLANS[effectivePlan].priceCents, now);
      return { ok: true as const, outcome: "past_due" as const, subscription: view(sub, now) };
    }
    applyRenewal(sub, dueDate, now);
    return { ok: true as const, outcome: "renewed" as const, subscription: view(sub, now) };
  });
}

export function changePlan(
  store: JsonStore,
  userId: string,
  subscriptionId: string,
  newPlanId: string,
  options: SubscriptionOptions = {},
): Result<{
  outcome: "upgraded" | "downgrade_scheduled" | "pending_cleared";
  prorationCents: number;
  subscription: SubscriptionView;
}> {
  const now = options.now ?? new Date();
  const chargeSucceeds = options.chargeSucceeds ?? true;
  if (!isPlanId(newPlanId)) return { ok: false, error: "UNKNOWN_PLAN" };
  return store.update((data) => {
    const found = findOwned(data, userId, subscriptionId);
    if ("error" in found) return { ok: false as const, error: found.error };
    const sub = found.sub;
    if (sub.status === "canceled" || sub.status === "past_due") {
      return { ok: false as const, error: "INVALID_TRANSITION" as const, from: sub.status, to: "plan_change" };
    }
    if (newPlanId === sub.planId) {
      if (sub.pendingPlanId) {
        sub.pendingPlanId = null;
        appendLedger(sub, "PLAN_CHANGE", 0, now);
        return {
          ok: true as const,
          outcome: "pending_cleared" as const,
          prorationCents: 0,
          subscription: view(sub, now),
        };
      }
      return { ok: false as const, error: "SAME_PLAN" as const };
    }
    const oldPrice = SUBSCRIPTION_PLANS[sub.planId].priceCents;
    const newPrice = SUBSCRIPTION_PLANS[newPlanId].priceCents;
    if (newPrice < oldPrice) {
      sub.pendingPlanId = newPlanId;
      appendLedger(sub, "PLAN_CHANGE_SCHEDULED", 0, now);
      // The scheduled entry names the target plan, not the current one.
      sub.ledger[sub.ledger.length - 1].planId = newPlanId;
      return {
        ok: true as const,
        outcome: "downgrade_scheduled" as const,
        prorationCents: 0,
        subscription: view(sub, now),
      };
    }
    // Upgrade: immediate, prorated over the remainder of the paid period.
    let prorationCents = 0;
    if (sub.status === "active") {
      const periodStart = Date.parse(sub.currentPeriodStart);
      const periodEnd = Date.parse(sub.currentPeriodEnd);
      const remainingMs = Math.max(0, periodEnd - now.getTime());
      prorationCents = Math.floor(((newPrice - oldPrice) * remainingMs) / (periodEnd - periodStart) + 0.5);
      if (!chargeSucceeds) return { ok: false as const, error: "PAYMENT_FAILED" as const };
    }
    sub.planId = newPlanId;
    sub.pendingPlanId = null;
    appendLedger(sub, prorationCents > 0 ? "PRORATION" : "PLAN_CHANGE", prorationCents, now);
    return {
      ok: true as const,
      outcome: "upgraded" as const,
      prorationCents,
      subscription: view(sub, now),
    };
  });
}

export function cancelSubscription(
  store: JsonStore,
  userId: string,
  subscriptionId: string,
  mode: "immediate" | "period_end",
  options: SubscriptionOptions = {},
): Result<{ outcome: "canceled" | "cancel_scheduled" | "already_scheduled"; subscription: SubscriptionView }> {
  const now = options.now ?? new Date();
  return store.update((data) => {
    const found = findOwned(data, userId, subscriptionId);
    if ("error" in found) return { ok: false as const, error: found.error };
    const sub = found.sub;
    if (sub.status === "canceled") {
      return { ok: false as const, error: "INVALID_TRANSITION" as const, from: sub.status, to: "canceled" };
    }
    if (mode === "period_end") {
      if (sub.cancelAtPeriodEnd) {
        return { ok: true as const, outcome: "already_scheduled" as const, subscription: view(sub, now) };
      }
      sub.cancelAtPeriodEnd = true;
      appendLedger(sub, "CANCEL", 0, now);
      return { ok: true as const, outcome: "cancel_scheduled" as const, subscription: view(sub, now) };
    }
    sub.entitlementEndsAt =
      sub.status === "past_due" && sub.dunning ? sub.dunning.graceEndsAt : sub.paidThrough;
    sub.status = "canceled";
    sub.canceledAt = now.toISOString();
    sub.dunning = null;
    appendLedger(sub, "CANCEL", 0, now);
    return { ok: true as const, outcome: "canceled" as const, subscription: view(sub, now) };
  });
}

export function listSubscriptions(
  store: JsonStore,
  userId: string,
  options: SubscriptionOptions = {},
): Result<{ subscriptions: SubscriptionView[] }> {
  const now = options.now ?? new Date();
  const data = store.read();
  if (!data.users.some((u) => u.id === userId)) return { ok: false, error: "UNKNOWN_USER" };
  return {
    ok: true,
    subscriptions: data.subscriptions.filter((s) => s.userId === userId).map((s) => view(s, now)),
  };
}
