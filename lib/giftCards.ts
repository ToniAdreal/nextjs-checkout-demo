import { createHash, randomBytes } from "node:crypto";
import type { JsonStore } from "./store";
import type { GiftCard, GiftCardLedgerEntry, GiftCardStatus, StoreData } from "./types";

/**
 * Gift cards / store credit: a prepaid balance ledger, demo scope.
 *
 * - Only a SHA-256 fingerprint of the card code is stored, never the code
 *   itself; the plaintext code is returned exactly once, at issue time.
 * - Every balance change is a ledger entry (ISSUE / REDEEM / REFUND /
 *   RELEASE / VOID) carrying the balance after it, so the current balance
 *   can always be re-derived by replaying the ledger.
 * - Every mutation bumps `version`. Redemption requires the version the
 *   caller last saw (optimistic concurrency): two checkouts that both read
 *   version N cannot both spend — the second is refused with
 *   GIFT_CARD_VERSION_CONFLICT instead of double-spending the balance.
 *   Inside this single-process demo the check also runs inside the same
 *   synchronous store update as order creation; the version guard is what
 *   a multi-instance deployment would enforce with a conditional UPDATE.
 *
 * Honest boundary: this is a demonstration ledger, not card issuance or
 * clearing. No real gift-card network, breakage accounting, or escheatment
 * rules are modeled.
 */

export type GiftCardError =
  | "UNKNOWN_GIFT_CARD"
  | "GIFT_CARD_EXPIRED"
  | "GIFT_CARD_VOID"
  | "GIFT_CARD_EMPTY"
  | "GIFT_CARD_VERSION_CONFLICT"
  | "INSUFFICIENT_GIFT_CARD_BALANCE"
  | "INVALID_GIFT_CARD_AMOUNT"
  | "INVALID_GIFT_CARD_EXPIRY"
  | "DUPLICATE_GIFT_CARD";

/** Public view of a card: never carries the code or its fingerprint. */
export interface GiftCardView {
  id: string;
  last4: string;
  initialCents: number;
  balanceCents: number;
  status: GiftCardStatus;
  version: number;
  expiresAt: string;
  ledger: GiftCardLedgerEntry[];
}

/** Codes compare case-insensitively, ignoring spaces and hyphens. */
export function normalizeGiftCardCode(code: string): string {
  return code.replace(/[\s-]/g, "").toUpperCase();
}

export function giftCardFingerprint(code: string): string {
  return createHash("sha256").update(normalizeGiftCardCode(code)).digest("hex");
}

function generateCode(): string {
  const raw = randomBytes(10).toString("hex").toUpperCase();
  return `GC-${raw.slice(0, 5)}-${raw.slice(5, 10)}-${raw.slice(10, 15)}-${raw.slice(15, 20)}`;
}

/**
 * Status as of `now`: void is sticky, expiry is derived from the clock
 * (at or after `expiresAt` the card no longer spends), a spent card reads
 * redeemed, anything else with a balance is active. A refund credited to a
 * redeemed card therefore reactivates it; a refund to an expired card
 * restores the ledger balance but the card stays expired.
 */
export function giftCardStatus(card: GiftCard, now: Date): GiftCardStatus {
  if (card.voidedAt) return "void";
  if (Date.parse(card.expiresAt) <= now.getTime()) return "expired";
  return card.balanceCents > 0 ? "active" : "redeemed";
}

export function giftCardView(card: GiftCard, now: Date): GiftCardView {
  return {
    id: card.id,
    last4: card.last4,
    initialCents: card.initialCents,
    balanceCents: card.balanceCents,
    status: giftCardStatus(card, now),
    version: card.version,
    expiresAt: card.expiresAt,
    ledger: card.ledger.map((entry) => ({ ...entry })),
  };
}

export function findGiftCard(data: StoreData, code: string): GiftCard | undefined {
  const fingerprint = giftCardFingerprint(code);
  return data.giftCards.find((card) => card.codeFingerprint === fingerprint);
}

function appendLedger(
  card: GiftCard,
  kind: GiftCardLedgerEntry["kind"],
  amountCents: number,
  now: Date,
  orderId: string | null,
  refundId: string | null = null,
): GiftCardLedgerEntry {
  card.balanceCents += amountCents;
  card.version += 1;
  const entry: GiftCardLedgerEntry = {
    id: `gcl_${randomBytes(8).toString("hex")}`,
    kind,
    amountCents,
    balanceAfterCents: card.balanceCents,
    orderId,
    refundId,
    createdAt: now.toISOString(),
  };
  card.ledger.push(entry);
  return entry;
}

export type IssueGiftCardResult =
  | { ok: true; code: string; card: GiftCardView }
  | { ok: false; error: GiftCardError };

/**
 * Issue a card. The plaintext `code` in the result is the only time it is
 * ever exposed; `code` may be injected for deterministic tests/demo seeds.
 */
export function issueGiftCard(
  store: JsonStore,
  input: { amountCents: number; expiresAt?: string; code?: string },
  now = new Date(),
): IssueGiftCardResult {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    return { ok: false, error: "INVALID_GIFT_CARD_AMOUNT" };
  }
  const expiresAt = input.expiresAt ?? new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000).toISOString();
  if (Number.isNaN(Date.parse(expiresAt)) || Date.parse(expiresAt) <= now.getTime()) {
    return { ok: false, error: "INVALID_GIFT_CARD_EXPIRY" };
  }
  const code = input.code?.trim() ? input.code.trim() : generateCode();
  if (normalizeGiftCardCode(code).length < 8) return { ok: false, error: "INVALID_GIFT_CARD_AMOUNT" };
  return store.update((data) => {
    if (findGiftCard(data, code)) return { ok: false, error: "DUPLICATE_GIFT_CARD" } as const;
    const card: GiftCard = {
      id: `gc_${randomBytes(8).toString("hex")}`,
      codeFingerprint: giftCardFingerprint(code),
      last4: normalizeGiftCardCode(code).slice(-4),
      initialCents: input.amountCents,
      balanceCents: 0,
      version: 0,
      expiresAt,
      voidedAt: null,
      createdAt: now.toISOString(),
      ledger: [],
    };
    appendLedger(card, "ISSUE", input.amountCents, now, null);
    data.giftCards.push(card);
    return { ok: true, code, card: giftCardView(card, now) } as const;
  });
}

export type GiftCardBalanceResult =
  | { ok: true; card: GiftCardView }
  | { ok: false; error: "UNKNOWN_GIFT_CARD" };

/** Balance lookup by code — what the storefront shows before checkout. */
export function giftCardBalance(store: JsonStore, code: string, now = new Date()): GiftCardBalanceResult {
  const card = findGiftCard(store.read() as StoreData, code);
  if (!card) return { ok: false, error: "UNKNOWN_GIFT_CARD" };
  return { ok: true, card: giftCardView(card, now) };
}

/**
 * Validate a card for spending inside an existing store update (checkout).
 * Returns the spendable card or a named refusal; never mutates.
 */
export function spendableGiftCard(
  data: StoreData,
  code: string,
  expectedVersion: number | undefined,
  now: Date,
): { ok: true; card: GiftCard } | { ok: false; error: GiftCardError } {
  const card = findGiftCard(data, code);
  if (!card) return { ok: false, error: "UNKNOWN_GIFT_CARD" };
  const status = giftCardStatus(card, now);
  if (status === "void") return { ok: false, error: "GIFT_CARD_VOID" };
  if (status === "expired") return { ok: false, error: "GIFT_CARD_EXPIRED" };
  if (expectedVersion !== undefined && expectedVersion !== card.version) {
    return { ok: false, error: "GIFT_CARD_VERSION_CONFLICT" };
  }
  if (card.balanceCents <= 0) return { ok: false, error: "GIFT_CARD_EMPTY" };
  return { ok: true, card };
}

/** Debit a validated card; the caller caps the amount at the order total. */
export function debitGiftCard(card: GiftCard, amountCents: number, orderId: string | null, now: Date): GiftCardLedgerEntry {
  return appendLedger(card, "REDEEM", -amountCents, now, orderId);
}

/** Credit a card back (refund share or expired-order release). */
export function creditGiftCard(
  card: GiftCard,
  amountCents: number,
  kind: "REFUND" | "RELEASE",
  orderId: string,
  now: Date,
  refundId: string | null = null,
): GiftCardLedgerEntry {
  return appendLedger(card, kind, amountCents, now, orderId, refundId);
}

export type RedeemGiftCardResult =
  | { ok: true; card: GiftCardView }
  | { ok: false; error: GiftCardError };

/**
 * Standalone redemption with the version guard: the caller presents the
 * version it read, and a stale version is refused even when the balance
 * would cover the amount — that refusal is the double-spend guard.
 */
export function redeemGiftCard(
  store: JsonStore,
  code: string,
  amountCents: number,
  expectedVersion: number,
  now = new Date(),
): RedeemGiftCardResult {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    return { ok: false, error: "INVALID_GIFT_CARD_AMOUNT" };
  }
  return store.update((data) => {
    const found = spendableGiftCard(data, code, expectedVersion, now);
    if (!found.ok) return found;
    if (amountCents > found.card.balanceCents) {
      return { ok: false, error: "INSUFFICIENT_GIFT_CARD_BALANCE" } as const;
    }
    debitGiftCard(found.card, amountCents, null, now);
    return { ok: true, card: giftCardView(found.card, now) } as const;
  });
}

/** Void a card: balance is written off in the ledger and can never spend. */
export function voidGiftCard(store: JsonStore, code: string, now = new Date()): RedeemGiftCardResult {
  return store.update((data) => {
    const card = findGiftCard(data, code);
    if (!card) return { ok: false, error: "UNKNOWN_GIFT_CARD" } as const;
    if (card.voidedAt) return { ok: false, error: "GIFT_CARD_VOID" } as const;
    card.voidedAt = now.toISOString();
    appendLedger(card, "VOID", -card.balanceCents, now, null);
    return { ok: true, card: giftCardView(card, now) } as const;
  });
}
