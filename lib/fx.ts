/**
 * Multi-currency pricing: present and quote an order total in a shopper's
 * currency while the catalog and ledger stay in the base currency (USD
 * cents). Rates are injected (`FxTable`) the same way pricing rules are;
 * `DEFAULT_FX` is sample data, not a live FX feed.
 *
 * Money rules (pinned so quotes reconcile):
 * - Amounts are integer minor units; each currency carries its ISO 4217
 *   exponent (USD/EUR 2, JPY/KRW 0, KWD/BHD 3), so a yen amount is whole
 *   yen and a dinar amount is thousandths.
 * - A rate is an integer count of micro-units: foreign major units per one
 *   base major unit, scaled by 1e6 (EUR 0.92 -> 920000). Conversion is
 *   exact rational arithmetic on BigInt — amount x rate(to) x 10^exp(to)
 *   over rate(from) x 10^exp(from) — rounded once at the end. No float
 *   ever touches a converted amount; floats appear only in display
 *   formatting.
 * - A quote may carry a markup (basis points kept by the merchant): it is
 *   folded into the same rational before the single rounding, never
 *   applied as a second rounding step, and the quote expires — a stale
 *   quote must be re-quoted, not honored.
 * - A converted breakdown converts the total directly and allocates it
 *   back across components by largest remainder, so the displayed parts
 *   always sum exactly to the displayed total.
 */

export interface CurrencyInfo {
  code: string;
  /** ISO 4217 minor-unit exponent: minor = major x 10^exponent. */
  exponent: number;
}

export const CURRENCIES: Record<string, CurrencyInfo> = {
  USD: { code: "USD", exponent: 2 },
  EUR: { code: "EUR", exponent: 2 },
  GBP: { code: "GBP", exponent: 2 },
  CNY: { code: "CNY", exponent: 2 },
  AUD: { code: "AUD", exponent: 2 },
  CAD: { code: "CAD", exponent: 2 },
  JPY: { code: "JPY", exponent: 0 },
  KRW: { code: "KRW", exponent: 0 },
  KWD: { code: "KWD", exponent: 3 },
  BHD: { code: "BHD", exponent: 3 },
};

export interface FxTable {
  base: string;
  /** Foreign major units per 1 base major unit, scaled by 1e6, integer. */
  rateMicros: Record<string, number>;
  /** ISO timestamp the rates were captured (provenance for the quote). */
  asOf: string;
}

/** Sample rates for the demo only — not a live feed. */
export const DEFAULT_FX: FxTable = {
  base: "USD",
  rateMicros: {
    EUR: 920_000,
    GBP: 790_000,
    CNY: 7_200_000,
    AUD: 1_520_000,
    CAD: 1_360_000,
    JPY: 149_500_000,
    KRW: 1_380_000_000,
    KWD: 308_000,
    BHD: 376_000,
  },
  asOf: "2026-12-31T00:00:00.000Z",
};

export type RoundingMode = "half-up" | "half-even" | "down" | "up";

export type FxResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: "UNKNOWN_CURRENCY" | "MISSING_RATE" | "INVALID_AMOUNT" | "INVALID_MARKUP"; currency?: string };

function normalize(code: string): string {
  return typeof code === "string" ? code.trim().toUpperCase() : "";
}

/** Rate in micros for a currency; the base itself is exactly 1e6. */
function rateFor(table: FxTable, code: string): number | null {
  if (code === normalize(table.base)) return 1_000_000;
  const rate = table.rateMicros[code];
  return Number.isInteger(rate) && rate > 0 ? rate : null;
}

/**
 * Round the exact rational numerator/denominator (denominator > 0) to an
 * integer. Modes are sign-symmetric: "down" truncates toward zero, "up"
 * rounds away from zero, half-up breaks ties away from zero, half-even
 * breaks ties to the even neighbor (banker's rounding).
 */
function divRound(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const quotient = abs / denominator;
  const remainder = abs % denominator;
  let rounded = quotient;
  if (remainder !== 0n) {
    if (mode === "up") rounded = quotient + 1n;
    else if (mode === "half-up" && remainder * 2n >= denominator) rounded = quotient + 1n;
    else if (mode === "half-even") {
      const twice = remainder * 2n;
      if (twice > denominator || (twice === denominator && quotient % 2n === 1n)) rounded = quotient + 1n;
    }
  }
  return negative ? -rounded : rounded;
}

export interface ConvertRequest {
  amountMinor: number;
  from: string;
  to: string;
  rounding?: RoundingMode;
  /** Merchant markup in basis points (0..10000), folded in pre-rounding. */
  markupBps?: number;
}

/**
 * Convert integer minor units between currencies through the table's base.
 * Same-currency conversion is the identity (markup still applies if asked).
 */
export function convertMinor(table: FxTable, request: ConvertRequest): FxResult<number> {
  const from = normalize(request.from);
  const to = normalize(request.to);
  if (!CURRENCIES[from]) return { ok: false, error: "UNKNOWN_CURRENCY", currency: from || request.from };
  if (!CURRENCIES[to]) return { ok: false, error: "UNKNOWN_CURRENCY", currency: to || request.to };
  if (!Number.isInteger(request.amountMinor)) return { ok: false, error: "INVALID_AMOUNT" };
  const markupBps = request.markupBps ?? 0;
  if (!Number.isInteger(markupBps) || markupBps < 0 || markupBps > 10000) {
    return { ok: false, error: "INVALID_MARKUP" };
  }
  const rateFrom = rateFor(table, from);
  if (rateFrom === null) return { ok: false, error: "MISSING_RATE", currency: from };
  const rateTo = rateFor(table, to);
  if (rateTo === null) return { ok: false, error: "MISSING_RATE", currency: to };

  const numerator =
    BigInt(request.amountMinor) *
    BigInt(rateTo) *
    10n ** BigInt(CURRENCIES[to].exponent) *
    BigInt(10000 - markupBps);
  const denominator =
    BigInt(rateFrom) * 10n ** BigInt(CURRENCIES[from].exponent) * 10000n;
  const converted = divRound(numerator, denominator, request.rounding ?? "half-up");
  return { ok: true, value: Number(converted) };
}

export interface FxQuote {
  from: string;
  to: string;
  amountMinor: number;
  convertedMinor: number;
  /** Effective pair rate (to major per 1 from major) scaled by 1e6. */
  pairRateMicros: number;
  markupBps: number;
  ratesAsOf: string;
  quotedAt: string;
  expiresAt: string;
}

export interface QuoteRequest extends ConvertRequest {
  /** How long the quote may be honored; default 15 minutes. */
  ttlMs?: number;
}

/** Quote a conversion at the table's rates; the quote carries its expiry. */
export function quoteFx(table: FxTable, request: QuoteRequest, now: Date): FxResult<FxQuote> {
  const converted = convertMinor(table, request);
  if (!converted.ok) return converted;
  const from = normalize(request.from);
  const to = normalize(request.to);
  const markupBps = request.markupBps ?? 0;
  // Display rate: pair rate after markup, rounded half-up at micro scale.
  const pairRateMicros = Number(
    divRound(
      BigInt(rateFor(table, to)!) * BigInt(10000 - markupBps) * 1_000_000n,
      BigInt(rateFor(table, from)!) * 10000n,
      "half-up",
    ),
  );
  const ttlMs = request.ttlMs ?? 15 * 60 * 1000;
  return {
    ok: true,
    value: {
      from,
      to,
      amountMinor: request.amountMinor,
      convertedMinor: converted.value,
      pairRateMicros,
      markupBps,
      ratesAsOf: table.asOf,
      quotedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    },
  };
}

/** A quote is fresh strictly before its expiry instant. */
export function isQuoteFresh(quote: FxQuote, now: Date): boolean {
  return now.getTime() < Date.parse(quote.expiresAt);
}

export interface ConvertedBreakdown {
  currency: string;
  totalMinor: number;
  components: Record<string, number>;
}

/**
 * Convert a signed breakdown (e.g. subtotal, discount as a negative, tax,
 * shipping) whose parts sum to `totalMinor`. The total converts directly;
 * parts are allocated from the converted total by largest remainder
 * (floor, then +1 to the largest fractional parts), so they sum exactly.
 */
export function convertBreakdown(
  table: FxTable,
  components: Record<string, number>,
  totalMinor: number,
  from: string,
  to: string,
  rounding: RoundingMode = "half-up",
): FxResult<ConvertedBreakdown> {
  const total = convertMinor(table, { amountMinor: totalMinor, from, to, rounding });
  if (!total.ok) return total;
  const keys = Object.keys(components);
  const parts: Record<string, number> = {};
  if (totalMinor === 0 || keys.length === 0) {
    for (const key of keys) parts[key] = 0;
    return { ok: true, value: { currency: normalize(to), totalMinor: total.value, components: parts } };
  }
  const exact = keys.map((key) => (total.value * components[key]) / totalMinor);
  const floors = exact.map((v) => Math.floor(v));
  let remainder = total.value - floors.reduce((sum, v) => sum + v, 0);
  const byFraction = exact
    .map((v, i) => ({ i, fraction: v - Math.floor(v) }))
    .sort((a, b) => b.fraction - a.fraction || a.i - b.i);
  for (const { i } of byFraction) {
    if (remainder <= 0) break;
    floors[i] += 1;
    remainder -= 1;
  }
  keys.forEach((key, i) => {
    parts[key] = floors[i];
  });
  return { ok: true, value: { currency: normalize(to), totalMinor: total.value, components: parts } };
}

/** Display formatting via Intl; the only place a float appears. */
export function formatMinor(amountMinor: number, code: string, locale = "en-US"): string {
  const currency = normalize(code);
  const info = CURRENCIES[currency];
  if (!info) throw new RangeError(`unknown currency: ${code}`);
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(
    amountMinor / 10 ** info.exponent,
  );
}
