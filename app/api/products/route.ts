import { searchCatalog } from "@/lib/catalogSearch";
import { inventorySnapshot } from "@/lib/checkout";
import { PRODUCTS } from "@/lib/products";
import { getStore } from "@/lib/store";

/**
 * Catalog search with live availability (onHand minus active reservations).
 *
 * Query params: `q` (free text), `category` and `priceBucket` (repeatable
 * or comma-separated facet selections), `pageSize` (clamped server-side),
 * and `cursor` (the opaque nextCursor from the previous page). With no
 * params this returns the first page of the whole catalog, as before.
 * Cursor problems are named 400s: INVALID_CURSOR for a malformed/tampered
 * cursor, CURSOR_STALE when the catalog or the query changed since the
 * cursor was minted, UNKNOWN_PRICE_BUCKET for an unrecognized bucket id.
 */
export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const multi = (name: string) =>
    params
      .getAll(name)
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean);
  const pageSizeParam = params.get("pageSize");

  const outcome = searchCatalog(PRODUCTS, {
    q: params.get("q") ?? undefined,
    categories: multi("category"),
    priceBuckets: multi("priceBucket"),
    pageSize: pageSizeParam === null ? undefined : Number(pageSizeParam),
    cursor: params.get("cursor") ?? undefined,
  });
  if (!outcome.ok) {
    return Response.json({ ok: false, error: outcome.error }, { status: 400 });
  }

  const levels = new Map(inventorySnapshot(getStore()).map((l) => [l.productId, l]));
  const { result } = outcome;
  return Response.json({
    ok: true,
    products: result.items.map((p) => ({ ...p, availability: levels.get(p.id) ?? null })),
    total: result.total,
    pageSize: result.pageSize,
    ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    facets: result.facets,
  });
}
