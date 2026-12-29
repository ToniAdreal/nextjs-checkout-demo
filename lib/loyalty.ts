import { randomBytes } from "node:crypto";
import type { JsonStore } from "./store";
import type {
  LoyaltyAccount,
  LoyaltyAllocation,
  LoyaltyLedgerEntry,
  LoyaltyLot,
  LoyaltyTier,
  StoreData,
} from "./types";

/**
 * Loyalty points ledger with earn / redeem / expiry, demo scope.
 *
 * - Points are granted as **lots**, each with its own expiry (365 days by
 *   default). Spending consumes lots FIFO by expiry — earliest expiry
 *   first, ties broken by grant order — so points closest to expiring
 *   are always spent before fresher ones. Every debit records its lot
 *   allocations on the ledger entry.
 * - Earn: 1 point per whole dollar actually charged to the payment card
 *   on a captured order (`pricing.cardCents`; the gift-card share earns
 *   nothing, so prepaid credit cannot double-dip). Tier multiplies the
 *   grant: bronze 1x, silver 1.25x, gold 1.5x, floored, with the tier
 *   taken from lifetime earned points *before* this grant. Earning is
 *   once per order under the deterministic key `earn:<orderId>`.
 * - Redeem: 1 point = 1 cent of discount, minimum 100 points per
 *   redemption. The redemption is recorded with its discount value;
 *   wiring that value into checkout pricing is deliberately out of scope
 *   here (see README honest boundary).
 * - Expiry is materialized, not just derived: every read and write first
 *   sweeps lots at or past `expiresAt` into EXPIRE ledger entries, so
 *   the ledger sum always equals the spendable balance and an expired
 *   point can never be redeemed by racing the clock.
 * - Clawback (refund path) takes points back from the refunded order's
 *   own lots first, then FIFO. Points already spent or expired cannot be
 *   taken: the balance never goes negative and the unrecoverable amount
 *   is reported as `shortfallPoints` instead of being silently dropped.
 * - Every mutating call is idempotent on its key: replaying the same key
 *   with the same request returns the original entry; reusing the key
 *   for a different request is IDEMPOTENCY_KEY_REUSED. Unknown accounts
 *   fail closed as UNKNOWN_USER.
 */

export const LOYALTY_EXPIRY_DAYS = 365;
export const LOYALTY_MIN_REDEEM_POINTS = 100;
export const LOYALTY_EXPIRING_SOON_DAYS = 30;

/** Lifetime-earned thresholds and earn multipliers, ascending. */
export const LOYALTY_TIERS: readonly { tier: LoyaltyTier; minLifetimeEarned: number; multiplierBps: number }[] = [
  { tier: "bronze", minLifetimeEarned: 0, multiplierBps: 10_000 },
  { tier: "silver", minLifetimeEarned: 500, multiplierBps: 12_500 },
  { tier: "gold", minLifetimeEarned: 2_000, multiplierBps: 15_000 },
];

export type LoyaltyError =
  | "UNKNOWN_USER"
  | "UNKNOWN_ORDER"
  | "ORDER_NOT_OWNED"
  | "ORDER_NOT_PAID"
  | "NO_POINTS_EARNED"
  | "INVALID_POINTS"
  | "BELOW_MINIMUM_REDEEM"
  | "INSUFFICIENT_POINTS"
  | "MISSING_IDEMPOTENCY_KEY"
  | "IDEMPOTENCY_KEY_REUSED";

export interface LoyaltyOptions {
  now?: Date;
  /** Lot lifetime in days for a new grant (default 365). Must be positive. */
  expiryDays?: number;
}

function accountFor(data: StoreData, userId: string): LoyaltyAccount {
  return (data.loyalty[userId] ??= { userId, lots: [], ledger: [] });
}

function userKnown(data: StoreData, userId: string): boolean {
  return data.users.some((u) => u.id === userId);
}

function availablePoints(account: LoyaltyAccount): number {
  return account.lots.reduce((sum, lot) => sum + lot.pointsRemaining, 0);
}

function lifetimeEarned(account: LoyaltyAccount): number {
  return account.ledger
    .filter((e) => e.kind === "EARN")
    .reduce((sum, e) => sum + e.points, 0);
}

export function tierForLifetime(lifetime: number): LoyaltyTier {
  let tier: LoyaltyTier = "bronze";
  for (const row of LOYALTY_TIERS) {
    if (lifetime >= row.minLifetimeEarned) tier = row.tier;
  }
  return tier;
}

function multiplierBpsFor(tier: LoyaltyTier): number {
  return LOYALTY_TIERS.find((row) => row.tier === tier)!.multiplierBps;
}

/** Lots in spend order: earliest expiry first, then earliest grant, then id. */
function spendOrder(lots: LoyaltyLot[]): LoyaltyLot[] {
  return [...lots].sort(
    (a, b) =>
      a.expiresAt.localeCompare(b.expiresAt) ||
      a.earnedAt.localeCompare(b.earnedAt) ||
      a.id.localeCompare(b.id),
  );
}

function appendEntry(
  account: LoyaltyAccount,
  entry: Omit<LoyaltyLedgerEntry, "id" | "balanceAfter">,
): LoyaltyLedgerEntry {
  const full: LoyaltyLedgerEntry = {
    ...entry,
    id: `loy_${randomBytes(8).toString("hex")}`,
    balanceAfter: availablePoints(account),
  };
  account.ledger.push(full);
  return full;
}

/**
 * Materialize expiry: lots at or past `expiresAt` lose their remaining
 * points to an EXPIRE entry (one per lot, deterministic key). Returns
 * the points expired by this sweep. Idempotent — a second sweep at the
 * same clock expires nothing.
 */
function sweepExpiry(account: LoyaltyAccount, now: Date): number {
  let expired = 0;
  for (const lot of spendOrder(account.lots)) {
    if (lot.pointsRemaining > 0 && now.getTime() >= Date.parse(lot.expiresAt)) {
      const points = lot.pointsRemaining;
      lot.pointsRemaining = 0;
      expired += points;
      appendEntry(account, {
        kind: "EXPIRE",
        points: -points,
        orderId: lot.sourceOrderId,
        idempotencyKey: `expire:${lot.id}`,
        requestFingerprint: `expire:${lot.id}:${points}`,
        allocations: [{ lotId: lot.id, points }],
        discountCents: 0,
        shortfallPoints: 0,
        createdAt: now.toISOString(),
      });
    }
  }
  return expired;
}

type ReplayCheck =
  | { state: "fresh" }
  | { state: "replay"; entry: LoyaltyLedgerEntry }
  | { state: "conflict" };

function checkReplay(account: LoyaltyAccount, key: string, fingerprint: string): ReplayCheck {
  const existing = account.ledger.find((e) => e.idempotencyKey === key);
  if (!existing) return { state: "fresh" };
  if (existing.requestFingerprint !== fingerprint) return { state: "conflict" };
  return { state: "replay", entry: existing };
}

function validPoints(points: number): boolean {
  return Number.isInteger(points) && points > 0;
}

export interface LoyaltyView {
  userId: string;
  availablePoints: number;
  /** Spendable points expiring within the next 30 days. */
  expiringSoonPoints: number;
  lifetimeEarned: number;
  lifetimeRedeemed: number;
  lifetimeExpired: number;
  lifetimeClawedBack: number;
  tier: LoyaltyTier;
  /** Next tier and lifetime points still needed for it; null at gold. */
  nextTier: { tier: LoyaltyTier; pointsNeeded: number } | null;
  lots: LoyaltyLot[];
  ledger: LoyaltyLedgerEntry[];
}

function viewOf(account: LoyaltyAccount, now: Date): LoyaltyView {
  const lifetime = lifetimeEarned(account);
  const tier = tierForLifetime(lifetime);
  const next = LOYALTY_TIERS.find((row) => row.minLifetimeEarned > lifetime) ?? null;
  const soonMs = now.getTime() + LOYALTY_EXPIRING_SOON_DAYS * 24 * 60 * 60 * 1000;
  const sumKind = (kind: LoyaltyLedgerEntry["kind"]) =>
    account.ledger.filter((e) => e.kind === kind).reduce((sum, e) => sum - e.points, 0);
  return {
    userId: account.userId,
    availablePoints: availablePoints(account),
    expiringSoonPoints: account.lots
      .filter((lot) => lot.pointsRemaining > 0 && Date.parse(lot.expiresAt) <= soonMs)
      .reduce((sum, lot) => sum + lot.pointsRemaining, 0),
    lifetimeEarned: lifetime,
    lifetimeRedeemed: sumKind("REDEEM"),
    lifetimeExpired: sumKind("EXPIRE"),
    lifetimeClawedBack: sumKind("CLAWBACK"),
    tier,
    nextTier: next ? { tier: next.tier, pointsNeeded: next.minLifetimeEarned - lifetime } : null,
    lots: spendOrder(account.lots).map((lot) => ({ ...lot })),
    ledger: account.ledger.map((e) => ({ ...e, allocations: e.allocations.map((a) => ({ ...a })) })),
  };
}

export type LoyaltyViewResult = { ok: true; account: LoyaltyView } | { ok: false; error: LoyaltyError };

/** Balance view; sweeps expiry first so the numbers are spendable truth. */
export function getLoyaltyAccount(store: JsonStore, userId: string, options: LoyaltyOptions = {}): LoyaltyViewResult {
  const now = options.now ?? new Date();
  return store.update((data) => {
    if (!userKnown(data, userId)) return { ok: false, error: "UNKNOWN_USER" } as const;
    const account = accountFor(data, userId);
    sweepExpiry(account, now);
    return { ok: true, account: viewOf(account, now) } as const;
  });
}

export type EarnResult =
  | { ok: true; outcome: "earned" | "replayed"; points: number; tier: LoyaltyTier; entry: LoyaltyLedgerEntry; account: LoyaltyView }
  | { ok: false; error: LoyaltyError };

function grantLot(
  account: LoyaltyAccount,
  points: number,
  orderId: string | null,
  key: string,
  fingerprint: string,
  now: Date,
  expiryDays: number,
): LoyaltyLedgerEntry {
  const lot: LoyaltyLot = {
    id: `lot_${randomBytes(8).toString("hex")}`,
    sourceOrderId: orderId,
    pointsGranted: points,
    pointsRemaining: points,
    earnedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + expiryDays * 24 * 60 * 60 * 1000).toISOString(),
  };
  account.lots.push(lot);
  return appendEntry(account, {
    kind: "EARN",
    points,
    orderId,
    idempotencyKey: key,
    requestFingerprint: fingerprint,
    allocations: [{ lotId: lot.id, points }],
    discountCents: 0,
    shortfallPoints: 0,
    createdAt: now.toISOString(),
  });
}

/**
 * Manual/operator grant of an explicit point amount (promotions, goodwill).
 * Order-driven earning goes through `earnPointsForOrder`.
 */
export function grantPoints(
  store: JsonStore,
  userId: string,
  input: { points: number; idempotencyKey: string },
  options: LoyaltyOptions = {},
): EarnResult {
  const now = options.now ?? new Date();
  const expiryDays = options.expiryDays ?? LOYALTY_EXPIRY_DAYS;
  if (!input.idempotencyKey) return { ok: false, error: "MISSING_IDEMPOTENCY_KEY" };
  if (!validPoints(input.points)) return { ok: false, error: "INVALID_POINTS" };
  if (!Number.isFinite(expiryDays) || expiryDays <= 0) throw new RangeError(`expiryDays must be positive, got ${expiryDays}`);
  const fingerprint = `grant:${input.points}:${expiryDays}`;
  return store.update((data) => {
    if (!userKnown(data, userId)) return { ok: false, error: "UNKNOWN_USER" } as const;
    const account = accountFor(data, userId);
    sweepExpiry(account, now);
    const replay = checkReplay(account, input.idempotencyKey, fingerprint);
    if (replay.state === "conflict") return { ok: false, error: "IDEMPOTENCY_KEY_REUSED" } as const;
    if (replay.state === "replay") {
      return {
        ok: true,
        outcome: "replayed",
        points: replay.entry.points,
        tier: tierForLifetime(lifetimeEarned(account)),
        entry: replay.entry,
        account: viewOf(account, now),
      } as const;
    }
    const entry = grantLot(account, input.points, null, input.idempotencyKey, fingerprint, now, expiryDays);
    return {
      ok: true,
      outcome: "earned",
      points: input.points,
      tier: tierForLifetime(lifetimeEarned(account)),
      entry,
      account: viewOf(account, now),
    } as const;
  });
}

/**
 * Earn points for a captured order: 1 point per whole dollar charged to
 * the payment card, tier-multiplied and floored. Once per order — a
 * replay returns the original grant. Pending/expired orders earn
 * nothing (`ORDER_NOT_PAID`); a fully gift-card-funded order earns zero
 * and is refused as `NO_POINTS_EARNED` rather than minting an empty lot.
 */
export function earnPointsForOrder(
  store: JsonStore,
  userId: string,
  orderId: string,
  options: LoyaltyOptions = {},
): EarnResult {
  const now = options.now ?? new Date();
  const expiryDays = options.expiryDays ?? LOYALTY_EXPIRY_DAYS;
  if (!Number.isFinite(expiryDays) || expiryDays <= 0) throw new RangeError(`expiryDays must be positive, got ${expiryDays}`);
  return store.update((data) => {
    if (!userKnown(data, userId)) return { ok: false, error: "UNKNOWN_USER" } as const;
    const order = data.orders.find((o) => o.id === orderId);
    if (!order) return { ok: false, error: "UNKNOWN_ORDER" } as const;
    if (order.userId !== userId) return { ok: false, error: "ORDER_NOT_OWNED" } as const;
    if (order.status !== "PAID" && order.status !== "PARTIALLY_REFUNDED") {
      return { ok: false, error: "ORDER_NOT_PAID" } as const;
    }
    const account = accountFor(data, userId);
    sweepExpiry(account, now);
    const key = `earn:${orderId}`;
    const fingerprint = `earn-order:${orderId}`;
    const replay = checkReplay(account, key, fingerprint);
    if (replay.state === "conflict") return { ok: false, error: "IDEMPOTENCY_KEY_REUSED" } as const;
    if (replay.state === "replay") {
      return {
        ok: true,
        outcome: "replayed",
        points: replay.entry.points,
        tier: tierForLifetime(lifetimeEarned(account)),
        entry: replay.entry,
        account: viewOf(account, now),
      } as const;
    }
    const tierBefore = tierForLifetime(lifetimeEarned(account));
    const basePoints = Math.floor(order.pricing.cardCents / 100);
    const points = Math.floor((basePoints * multiplierBpsFor(tierBefore)) / 10_000);
    if (points <= 0) return { ok: false, error: "NO_POINTS_EARNED" } as const;
    const entry = grantLot(account, points, orderId, key, fingerprint, now, expiryDays);
    return {
      ok: true,
      outcome: "earned",
      points,
      tier: tierForLifetime(lifetimeEarned(account)),
      entry,
      account: viewOf(account, now),
    } as const;
  });
}

/** Consume `points` from lots in the given order; caller checked sufficiency (or accepts partial). */
function consumeLots(orderedLots: LoyaltyLot[], points: number): { allocations: LoyaltyAllocation[]; taken: number } {
  const allocations: LoyaltyAllocation[] = [];
  let remaining = points;
  for (const lot of orderedLots) {
    if (remaining <= 0) break;
    if (lot.pointsRemaining <= 0) continue;
    const take = Math.min(lot.pointsRemaining, remaining);
    lot.pointsRemaining -= take;
    remaining -= take;
    allocations.push({ lotId: lot.id, points: take });
  }
  return { allocations, taken: points - remaining };
}

export type RedeemResult =
  | { ok: true; outcome: "redeemed" | "replayed"; points: number; discountCents: number; entry: LoyaltyLedgerEntry; account: LoyaltyView }
  | { ok: false; error: LoyaltyError; availablePoints?: number };

/**
 * Redeem points for discount value (1 point = 1 cent, minimum 100).
 * Expired points are swept first and never count toward the balance;
 * asking for more than the spendable balance is `INSUFFICIENT_POINTS`
 * naming what is actually available, and nothing is debited.
 */
export function redeemPoints(
  store: JsonStore,
  userId: string,
  input: { points: number; idempotencyKey: string },
  options: LoyaltyOptions = {},
): RedeemResult {
  const now = options.now ?? new Date();
  if (!input.idempotencyKey) return { ok: false, error: "MISSING_IDEMPOTENCY_KEY" };
  if (!validPoints(input.points)) return { ok: false, error: "INVALID_POINTS" };
  if (input.points < LOYALTY_MIN_REDEEM_POINTS) return { ok: false, error: "BELOW_MINIMUM_REDEEM" };
  const fingerprint = `redeem:${input.points}`;
  return store.update((data) => {
    if (!userKnown(data, userId)) return { ok: false, error: "UNKNOWN_USER" } as const;
    const account = accountFor(data, userId);
    sweepExpiry(account, now);
    const replay = checkReplay(account, input.idempotencyKey, fingerprint);
    if (replay.state === "conflict") return { ok: false, error: "IDEMPOTENCY_KEY_REUSED" } as const;
    if (replay.state === "replay") {
      return {
        ok: true,
        outcome: "replayed",
        points: -replay.entry.points,
        discountCents: replay.entry.discountCents,
        entry: replay.entry,
        account: viewOf(account, now),
      } as const;
    }
    const available = availablePoints(account);
    if (input.points > available) {
      return { ok: false, error: "INSUFFICIENT_POINTS", availablePoints: available } as const;
    }
    const { allocations } = consumeLots(spendOrder(account.lots), input.points);
    const entry = appendEntry(account, {
      kind: "REDEEM",
      points: -input.points,
      orderId: null,
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: fingerprint,
      allocations,
      discountCents: input.points,
      shortfallPoints: 0,
      createdAt: now.toISOString(),
    });
    return {
      ok: true,
      outcome: "redeemed",
      points: input.points,
      discountCents: input.points,
      entry,
      account: viewOf(account, now),
    } as const;
  });
}

export type ClawbackResult =
  | { ok: true; outcome: "clawed_back" | "replayed"; clawedPoints: number; shortfallPoints: number; entry: LoyaltyLedgerEntry | null; account: LoyaltyView }
  | { ok: false; error: LoyaltyError };

/**
 * Take points back after a refund. The refunded order's own lots are
 * consumed first, then the rest FIFO. If some points were already spent
 * or expired, only what remains is taken and the rest is reported as
 * `shortfallPoints` — the balance never goes negative. A clawback that
 * recovers nothing records no ledger entry but still reports the
 * shortfall (and is not replayable, since nothing was applied).
 */
export function clawbackPoints(
  store: JsonStore,
  userId: string,
  input: { points: number; orderId?: string | null; idempotencyKey: string },
  options: LoyaltyOptions = {},
): ClawbackResult {
  const now = options.now ?? new Date();
  if (!input.idempotencyKey) return { ok: false, error: "MISSING_IDEMPOTENCY_KEY" };
  if (!validPoints(input.points)) return { ok: false, error: "INVALID_POINTS" };
  const orderId = input.orderId ?? null;
  const fingerprint = `clawback:${input.points}:${orderId ?? ""}`;
  return store.update((data) => {
    if (!userKnown(data, userId)) return { ok: false, error: "UNKNOWN_USER" } as const;
    const account = accountFor(data, userId);
    sweepExpiry(account, now);
    const replay = checkReplay(account, input.idempotencyKey, fingerprint);
    if (replay.state === "conflict") return { ok: false, error: "IDEMPOTENCY_KEY_REUSED" } as const;
    if (replay.state === "replay") {
      return {
        ok: true,
        outcome: "replayed",
        clawedPoints: -replay.entry.points,
        shortfallPoints: replay.entry.shortfallPoints,
        entry: replay.entry,
        account: viewOf(account, now),
      } as const;
    }
    const ordered = spendOrder(account.lots);
    const ownFirst = [
      ...ordered.filter((lot) => orderId !== null && lot.sourceOrderId === orderId),
      ...ordered.filter((lot) => orderId === null || lot.sourceOrderId !== orderId),
    ];
    const { allocations, taken } = consumeLots(ownFirst, input.points);
    const shortfall = input.points - taken;
    if (taken === 0) {
      return {
        ok: true,
        outcome: "clawed_back",
        clawedPoints: 0,
        shortfallPoints: shortfall,
        entry: null,
        account: viewOf(account, now),
      } as const;
    }
    const entry = appendEntry(account, {
      kind: "CLAWBACK",
      points: -taken,
      orderId,
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: fingerprint,
      allocations,
      discountCents: 0,
      shortfallPoints: shortfall,
      createdAt: now.toISOString(),
    });
    return {
      ok: true,
      outcome: "clawed_back",
      clawedPoints: taken,
      shortfallPoints: shortfall,
      entry,
      account: viewOf(account, now),
    } as const;
  });
}
