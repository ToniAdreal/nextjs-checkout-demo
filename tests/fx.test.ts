import { describe, expect, it } from "vitest";
import {
  DEFAULT_FX,
  convertBreakdown,
  convertMinor,
  formatMinor,
  isQuoteFresh,
  quoteFx,
  type FxTable,
} from "@/lib/fx";
import { POST as quoteRoute } from "@/app/api/fx/quote/route";

const HALF_TABLE: FxTable = { base: "USD", rateMicros: { EUR: 500_000 }, asOf: "2026-12-31T00:00:00.000Z" };

describe("convertMinor", () => {
  it("converts between two-decimal currencies through the base", () => {
    // $68.61 at EUR 0.92 = EUR 63.1212 -> 6312 euro cents.
    expect(convertMinor(DEFAULT_FX, { amountMinor: 6861, from: "USD", to: "EUR" })).toEqual({ ok: true, value: 6312 });
    // And back: EUR 63.12 / 0.92 = $68.6087 -> 6861 cents.
    expect(convertMinor(DEFAULT_FX, { amountMinor: 6312, from: "EUR", to: "USD" })).toEqual({ ok: true, value: 6861 });
    // Cross rate EUR -> GBP goes through USD: 100.00 EUR = $108.6957 = GBP 85.8696.
    expect(convertMinor(DEFAULT_FX, { amountMinor: 10000, from: "EUR", to: "GBP" })).toEqual({ ok: true, value: 8587 });
  });

  it("honors ISO 4217 exponents: zero-decimal JPY and three-decimal KWD", () => {
    // $68.61 x 149.5 = JPY 10,257.195 -> whole yen.
    expect(convertMinor(DEFAULT_FX, { amountMinor: 6861, from: "USD", to: "JPY" })).toEqual({ ok: true, value: 10257 });
    // $68.61 x 0.308 = KWD 21.13188 -> 21,132 fils.
    expect(convertMinor(DEFAULT_FX, { amountMinor: 6861, from: "USD", to: "KWD" })).toEqual({ ok: true, value: 21132 });
    // Identity keeps the amount untouched.
    expect(convertMinor(DEFAULT_FX, { amountMinor: 10257, from: "JPY", to: "JPY" })).toEqual({ ok: true, value: 10257 });
  });

  it("rounds ties per mode, sign-symmetrically", () => {
    // At EUR 0.5, $1.01 is exactly 50.5 euro cents.
    const tie = { amountMinor: 101, from: "USD", to: "EUR" } as const;
    expect(convertMinor(HALF_TABLE, { ...tie, rounding: "half-up" })).toEqual({ ok: true, value: 51 });
    expect(convertMinor(HALF_TABLE, { ...tie, rounding: "half-even" })).toEqual({ ok: true, value: 50 });
    expect(convertMinor(HALF_TABLE, { ...tie, rounding: "down" })).toEqual({ ok: true, value: 50 });
    expect(convertMinor(HALF_TABLE, { ...tie, rounding: "up" })).toEqual({ ok: true, value: 51 });
    // $1.03 = 51.5 -> half-even goes to the even neighbor 52.
    expect(convertMinor(HALF_TABLE, { amountMinor: 103, from: "USD", to: "EUR", rounding: "half-even" })).toEqual({
      ok: true,
      value: 52,
    });
    // Negative amounts mirror: half-up away from zero, down toward zero.
    expect(convertMinor(HALF_TABLE, { amountMinor: -101, from: "USD", to: "EUR", rounding: "half-up" })).toEqual({
      ok: true,
      value: -51,
    });
    expect(convertMinor(HALF_TABLE, { amountMinor: -101, from: "USD", to: "EUR", rounding: "down" })).toEqual({
      ok: true,
      value: -50,
    });
  });

  it("folds markup into the single rounding", () => {
    // 100 bps markup on the EUR conversion: 6312.12 x 0.99 = 6248.9988 -> 6249.
    expect(convertMinor(DEFAULT_FX, { amountMinor: 6861, from: "USD", to: "EUR", markupBps: 100 })).toEqual({
      ok: true,
      value: 6249,
    });
    expect(convertMinor(DEFAULT_FX, { amountMinor: 6861, from: "USD", to: "EUR", markupBps: 10001 })).toEqual({
      ok: false,
      error: "INVALID_MARKUP",
    });
  });

  it("names unknown currencies, missing rates, and non-integer amounts", () => {
    expect(convertMinor(DEFAULT_FX, { amountMinor: 100, from: "USD", to: "XXX" })).toEqual({
      ok: false,
      error: "UNKNOWN_CURRENCY",
      currency: "XXX",
    });
    expect(convertMinor(HALF_TABLE, { amountMinor: 100, from: "USD", to: "CNY" })).toEqual({
      ok: false,
      error: "MISSING_RATE",
      currency: "CNY",
    });
    expect(convertMinor(DEFAULT_FX, { amountMinor: 10.5, from: "USD", to: "EUR" })).toEqual({
      ok: false,
      error: "INVALID_AMOUNT",
    });
    // Lowercase codes normalize.
    expect(convertMinor(DEFAULT_FX, { amountMinor: 6861, from: "usd", to: "eur" })).toEqual({ ok: true, value: 6312 });
  });

  it("round-trips through a zero-decimal currency within a cent", () => {
    const yen = convertMinor(DEFAULT_FX, { amountMinor: 6861, from: "USD", to: "JPY" });
    expect(yen.ok).toBe(true);
    const back = convertMinor(DEFAULT_FX, { amountMinor: yen.ok ? yen.value : 0, from: "JPY", to: "USD" });
    // JPY 10,257 / 149.5 = $68.6087 -> back to exactly 6861 cents.
    expect(back).toEqual({ ok: true, value: 6861 });
  });
});

describe("quoteFx", () => {
  it("carries pair rate, markup, provenance, and expiry", () => {
    const now = new Date("2026-12-31T08:00:00.000Z");
    const result = quoteFx(DEFAULT_FX, { amountMinor: 6861, from: "USD", to: "EUR", markupBps: 100, ttlMs: 60_000 }, now);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.convertedMinor).toBe(6249);
    // 0.92 x 0.99 = 0.9108 exactly.
    expect(result.value.pairRateMicros).toBe(910_800);
    expect(result.value.ratesAsOf).toBe(DEFAULT_FX.asOf);
    expect(result.value.expiresAt).toBe("2026-12-31T08:01:00.000Z");
    expect(isQuoteFresh(result.value, new Date("2026-12-31T08:00:59.999Z"))).toBe(true);
    // At the expiry instant the quote is stale and must be re-quoted.
    expect(isQuoteFresh(result.value, new Date("2026-12-31T08:01:00.000Z"))).toBe(false);
  });
});

describe("convertBreakdown", () => {
  it("allocates the converted total so signed parts sum exactly", () => {
    // The README worked example: 6695 - 670 + 437 + 399 = 6861 -> EUR 6312.
    const result = convertBreakdown(
      DEFAULT_FX,
      { subtotalCents: 6695, discountCents: -670, taxCents: 437, shippingCents: 399 },
      6861,
      "USD",
      "EUR",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.totalMinor).toBe(6312);
    const parts = result.value.components;
    expect(parts.subtotalCents + parts.discountCents + parts.taxCents + parts.shippingCents).toBe(6312);
    expect(parts.discountCents).toBeLessThan(0);
    // Each part is within one minor unit of converting it directly.
    for (const [key, cents] of Object.entries({ subtotalCents: 6695, discountCents: -670, taxCents: 437, shippingCents: 399 })) {
      const direct = convertMinor(DEFAULT_FX, { amountMinor: cents, from: "USD", to: "EUR" });
      expect(direct.ok && Math.abs(parts[key] - direct.value)).toBeLessThanOrEqual(1);
    }
  });

  it("zeroes parts for a zero total", () => {
    const result = convertBreakdown(DEFAULT_FX, { subtotalCents: 0, taxCents: 0 }, 0, "USD", "JPY");
    expect(result).toEqual({
      ok: true,
      value: { currency: "JPY", totalMinor: 0, components: { subtotalCents: 0, taxCents: 0 } },
    });
  });
});

describe("formatMinor and the quote route", () => {
  it("formats by exponent", () => {
    expect(formatMinor(6861, "USD")).toBe("$68.61");
    expect(formatMinor(10257, "JPY")).toContain("10,257");
    expect(formatMinor(21132, "KWD")).toContain("21.132");
    expect(() => formatMinor(100, "XXX")).toThrow(RangeError);
  });

  it("POST /api/fx/quote returns the quote with formatted amounts", async () => {
    const res = await quoteRoute(
      new Request("http://localhost/api/fx/quote", {
        method: "POST",
        body: JSON.stringify({ amountMinor: 6861, toCurrency: "JPY" }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; quote: { convertedMinor: number }; formatted: { from: string } };
    expect(body.ok).toBe(true);
    expect(body.quote.convertedMinor).toBe(10257);
    expect(body.formatted.from).toBe("$68.61");

    const bad = await quoteRoute(
      new Request("http://localhost/api/fx/quote", { method: "POST", body: JSON.stringify({ toCurrency: "EUR" }) }),
    );
    expect(bad.status).toBe(400);
    const unknown = await quoteRoute(
      new Request("http://localhost/api/fx/quote", {
        method: "POST",
        body: JSON.stringify({ amountMinor: 100, toCurrency: "XXX" }),
      }),
    );
    expect(unknown.status).toBe(422);
  });
});
