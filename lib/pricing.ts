import type { OrderLine, OrderPricing, PricedLine } from "./types";

/**
 * Order pricing: promotions, region tax, and shipping tiers, all in integer
 * cents. The rules are injected (`PricingConfig`) so tests and deployments
 * can supply their own tables; `DEFAULT_PRICING` is the sample configuration
 * the storefront uses. The tax table is sample data, not a tax engine.
 *
 * Pinned rounding rules (so totals reconcile to the cent):
 * - Percent discounts round half-up on the whole subtotal.
 * - Tax is computed once on the discounted subtotal (never per line) and
 *   rounds half-up.
 * - Discount, tax, and shipping are allocated back to lines by largest
 *   remainder, proportional to line subtotal, so per-line amounts always
 *   sum exactly to the order-level amounts. Refunds price returned units
 *   from those allocations (see lib/checkout.ts).
 */

export interface PromoCode {
  code: string;
  kind: "percent" | "fixed";
  /** Whole percent off the subtotal (1-100); required for kind "percent". */
  percentOff?: number;
  /** Cents off the subtotal; required for kind "fixed", capped at subtotal. */
  amountCents?: number;
  /** Minimum pre-discount subtotal for the code to apply. */
  minSubtotalCents?: number;
  /** ISO timestamp; at or after this instant the code no longer applies. */
  expiresAt?: string;
  /** When true, one user may redeem the code on at most one live order. */
  singleUsePerUser?: boolean;
}

export interface ShippingTier {
  /** Discounted subtotal at or above which this tier applies. */
  minCents: number;
  feeCents: number;
}

export interface PricingConfig {
  promos: PromoCode[];
  /** Region code -> tax rate in basis points (725 = 7.25%). */
  taxRatesBps: Record<string, number>;
  shippingTiers: ShippingTier[];
  /** Discounted subtotal at or above which shipping is free. */
  freeShippingThresholdCents: number;
  /** Whether line refunds also return the allocated shipping share. */
  refundShipping?: boolean;
}

export const DEFAULT_PRICING: PricingConfig = {
  promos: [
    { code: "WELCOME10", kind: "percent", percentOff: 10, minSubtotalCents: 2000, singleUsePerUser: true },
    { code: "SAVE500", kind: "fixed", amountCents: 500, minSubtotalCents: 5000, expiresAt: "2027-12-31T00:00:00.000Z" },
  ],
  // Sample rates for the demo only — not a real tax table.
  taxRatesBps: { CA: 725, NY: 800, TX: 625, OR: 0 },
  shippingTiers: [
    { minCents: 0, feeCents: 599 },
    { minCents: 2500, feeCents: 399 },
  ],
  freeShippingThresholdCents: 7500,
  refundShipping: false,
};

/** Fail fast on a malformed injected config instead of mispricing orders. */
export function assertPricingConfig(config: PricingConfig): void {
  const seen = new Set<string>();
  for (const promo of config.promos) {
    const code = promo.code?.trim().toUpperCase();
    if (!code) throw new RangeError("promo code must be non-empty");
    if (seen.has(code)) throw new RangeError(`duplicate promo code: ${code}`);
    seen.add(code);
    if (promo.kind === "percent") {
      if (!Number.isInteger(promo.percentOff) || promo.percentOff! < 1 || promo.percentOff! > 100) {
        throw new RangeError(`promo ${code}: percentOff must be an integer in 1..100`);
      }
    } else if (promo.kind === "fixed") {
      if (!Number.isInteger(promo.amountCents) || promo.amountCents! <= 0) {
        throw new RangeError(`promo ${code}: amountCents must be a positive integer`);
      }
    } else {
      throw new RangeError(`promo ${code}: unknown kind`);
    }
    if (promo.minSubtotalCents !== undefined && (!Number.isInteger(promo.minSubtotalCents) || promo.minSubtotalCents < 0)) {
      throw new RangeError(`promo ${code}: minSubtotalCents must be a non-negative integer`);
    }
    if (promo.expiresAt !== undefined && Number.isNaN(Date.parse(promo.expiresAt))) {
      throw new RangeError(`promo ${code}: expiresAt must be an ISO timestamp`);
    }
  }
  for (const [region, bps] of Object.entries(config.taxRatesBps)) {
    if (!Number.isInteger(bps) || bps < 0 || bps > 10000) {
      throw new RangeError(`tax rate for ${region} must be integer basis points in 0..10000`);
    }
  }
  if (!config.shippingTiers.length) throw new RangeError("shippingTiers must not be empty");
  for (const tier of config.shippingTiers) {
    if (!Number.isInteger(tier.minCents) || tier.minCents < 0 || !Number.isInteger(tier.feeCents) || tier.feeCents < 0) {
      throw new RangeError("shipping tiers need non-negative integer minCents/feeCents");
    }
  }
  if (!Number.isInteger(config.freeShippingThresholdCents) || config.freeShippingThresholdCents < 0) {
    throw new RangeError("freeShippingThresholdCents must be a non-negative integer");
  }
}

/** Half-up division for non-negative integers: round(numerator/denominator). */
function divRoundHalfUp(numerator: number, denominator: number): number {
  return Math.floor((numerator * 2 + denominator) / (denominator * 2));
}

/**
 * Split `amountCents` across lines proportional to `weights` (line
 * subtotals) by largest remainder, so the parts sum exactly to the whole.
 * Ties break toward earlier lines, keeping the split deterministic.
 */
export function allocateCents(amountCents: number, weights: readonly number[]): number[] {
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  if (amountCents === 0 || totalWeight === 0) return weights.map(() => 0);
  const exact = weights.map((w) => (amountCents * w) / totalWeight);
  const parts = exact.map((v) => Math.floor(v));
  let remainder = amountCents - parts.reduce((sum, v) => sum + v, 0);
  const byFraction = exact
    .map((v, i) => ({ i, fraction: v - Math.floor(v) }))
    .sort((a, b) => b.fraction - a.fraction || a.i - b.i);
  for (const { i } of byFraction) {
    if (remainder <= 0) break;
    parts[i] += 1;
    remainder -= 1;
  }
  return parts;
}

export type PricingResult =
  | { ok: true; pricing: OrderPricing }
  | { ok: false; error: "UNKNOWN_PROMO" | "PROMO_EXPIRED" | "UNKNOWN_REGION" }
  | { ok: false; error: "PROMO_MIN_SUBTOTAL"; minSubtotalCents: number; subtotalCents: number };

export interface PricingRequest {
  /** At most one promo code per order (mutual exclusion is structural). */
  promoCode?: string;
  region?: string;
}

/**
 * Price an order's lines. Promo single-use is NOT checked here — it needs
 * the order history, so checkout enforces it against the store; this
 * function validates the code itself (existence, expiry, minimum subtotal).
 */
export function priceOrder(
  lines: readonly OrderLine[],
  config: PricingConfig,
  request: PricingRequest,
  now: Date,
): PricingResult {
  assertPricingConfig(config);
  const subtotalCents = lines.reduce((sum, l) => sum + l.unitPriceCents * l.quantity, 0);

  let promo: PromoCode | null = null;
  let discountCents = 0;
  const rawCode = request.promoCode?.trim();
  if (rawCode) {
    promo = config.promos.find((p) => p.code.toUpperCase() === rawCode.toUpperCase()) ?? null;
    if (!promo) return { ok: false, error: "UNKNOWN_PROMO" };
    if (promo.expiresAt && Date.parse(promo.expiresAt) <= now.getTime()) {
      return { ok: false, error: "PROMO_EXPIRED" };
    }
    if (promo.minSubtotalCents !== undefined && subtotalCents < promo.minSubtotalCents) {
      return { ok: false, error: "PROMO_MIN_SUBTOTAL", minSubtotalCents: promo.minSubtotalCents, subtotalCents };
    }
    discountCents =
      promo.kind === "percent"
        ? divRoundHalfUp(subtotalCents * promo.percentOff!, 100)
        : Math.min(promo.amountCents!, subtotalCents);
  }

  const region = request.region?.trim().toUpperCase() || null;
  let taxRateBps = 0;
  if (region) {
    if (!(region in config.taxRatesBps)) return { ok: false, error: "UNKNOWN_REGION" };
    taxRateBps = config.taxRatesBps[region];
  }

  const discountedCents = subtotalCents - discountCents;
  // Tax base is the discounted subtotal, rounded half-up once per order.
  const taxCents = divRoundHalfUp(discountedCents * taxRateBps, 10000);

  let shippingCents = 0;
  if (discountedCents < config.freeShippingThresholdCents) {
    const tier = [...config.shippingTiers]
      .sort((a, b) => b.minCents - a.minCents)
      .find((t) => discountedCents >= t.minCents);
    shippingCents = tier?.feeCents ?? 0;
  }

  const weights = lines.map((l) => l.unitPriceCents * l.quantity);
  const discountParts = allocateCents(discountCents, weights);
  const taxParts = allocateCents(taxCents, weights);
  const shippingParts = allocateCents(shippingCents, weights);
  const pricedLines: PricedLine[] = lines.map((line, i) => ({
    productId: line.productId,
    subtotalCents: weights[i],
    discountCents: discountParts[i],
    taxCents: taxParts[i],
    shippingCents: shippingParts[i],
    totalCents: weights[i] - discountParts[i] + taxParts[i] + shippingParts[i],
  }));

  return {
    ok: true,
    pricing: {
      promoCode: promo ? promo.code.toUpperCase() : null,
      region,
      taxRateBps,
      subtotalCents,
      discountCents,
      taxCents,
      shippingCents,
      totalCents: discountedCents + taxCents + shippingCents,
      refundShipping: config.refundShipping ?? false,
      // Gift-card split is applied by checkout, which owns the balance.
      giftCardCents: 0,
      cardCents: discountedCents + taxCents + shippingCents,
      lines: pricedLines,
    },
  };
}

/** The breakdown for an order priced without a pricing config (legacy). */
export function unpricedBreakdown(lines: readonly OrderLine[]): OrderPricing {
  const pricedLines: PricedLine[] = lines.map((line) => {
    const subtotalCents = line.unitPriceCents * line.quantity;
    return { productId: line.productId, subtotalCents, discountCents: 0, taxCents: 0, shippingCents: 0, totalCents: subtotalCents };
  });
  const subtotalCents = pricedLines.reduce((sum, l) => sum + l.subtotalCents, 0);
  return {
    promoCode: null,
    region: null,
    taxRateBps: 0,
    subtotalCents,
    discountCents: 0,
    taxCents: 0,
    shippingCents: 0,
    totalCents: subtotalCents,
    refundShipping: false,
    giftCardCents: 0,
    cardCents: subtotalCents,
    lines: pricedLines,
  };
}
