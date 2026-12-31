import { DEFAULT_FX, formatMinor, quoteFx } from "@/lib/fx";
import { jsonError } from "@/lib/http";

/**
 * POST /api/fx/quote — { amountMinor, fromCurrency?, toCurrency, markupBps? }
 * quotes a multi-currency presentation of a base-currency amount. The quote
 * carries its pair rate, markup, rate provenance, and expiry; the ledger
 * amount itself never changes currency.
 */
export async function POST(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as {
    amountMinor?: number;
    fromCurrency?: string;
    toCurrency?: string;
    markupBps?: number;
  } | null;
  if (!body || !Number.isInteger(body.amountMinor) || typeof body.toCurrency !== "string" || !body.toCurrency.trim()) {
    return jsonError("MISSING_FIELDS", 400);
  }
  const result = quoteFx(
    DEFAULT_FX,
    {
      amountMinor: body.amountMinor!,
      from: typeof body.fromCurrency === "string" && body.fromCurrency.trim() ? body.fromCurrency : DEFAULT_FX.base,
      to: body.toCurrency,
      markupBps: body.markupBps,
    },
    new Date(),
  );
  if (!result.ok) return Response.json(result, { status: 422 });
  const quote = result.value;
  return Response.json({
    ok: true,
    quote,
    formatted: {
      from: formatMinor(quote.amountMinor, quote.from),
      to: formatMinor(quote.convertedMinor, quote.to),
    },
  });
}
