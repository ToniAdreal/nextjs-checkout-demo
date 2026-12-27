import type { Product } from "./types";

/**
 * Catalog search: normalized token search with category / price facets and
 * stable cursor pagination over the in-memory product catalog.
 *
 * Relevance is pinned and deterministic. Every query token must match
 * (AND semantics); per token the best field wins:
 *   name exact token 10 > name prefix 6 > description exact 3 > description prefix 1
 * Results sort by score desc, then name asc, then id asc — the id is the
 * final tie-break, so equal-score/equal-name products still have a total
 * order and cursor pages never repeat or skip a row.
 *
 * Facet counts follow standard faceted-search semantics: each facet is
 * counted over the set filtered by the query and the *other* facet, but
 * not by itself, so selecting a category does not collapse the other
 * category counts to zero.
 *
 * Cursors are opaque base64url. They carry the sort key (score, name, id)
 * of the last row served plus fingerprints of the catalog and of the
 * query/filter set, sealed with a checksum. A cursor minted against a
 * changed catalog or a different query fails as CURSOR_STALE instead of
 * silently paging the wrong set; a malformed or tampered cursor fails as
 * INVALID_CURSOR.
 *
 * Honest boundary: this is a linear scan over an in-memory catalog, not a
 * search engine — no inverted index, stemming, synonyms, or typo tolerance
 * beyond prefix matching.
 */

export const PRICE_BUCKETS = [
  { id: "under-10", label: "Under $10", minCents: 0, maxCents: 999 },
  { id: "10-to-25", label: "$10 to $25", minCents: 1000, maxCents: 2499 },
  { id: "25-to-100", label: "$25 to $100", minCents: 2500, maxCents: 9999 },
  { id: "100-plus", label: "$100 and up", minCents: 10000, maxCents: Number.POSITIVE_INFINITY },
] as const;

export type PriceBucketId = (typeof PRICE_BUCKETS)[number]["id"];

export const DEFAULT_PAGE_SIZE = 12;
export const MAX_PAGE_SIZE = 50;

export interface CatalogQuery {
  /** Free text; tokenized after normalization. Empty/absent matches all. */
  q?: string;
  /** Selected categories (OR within the facet). */
  categories?: string[];
  /** Selected price buckets (OR within the facet). */
  priceBuckets?: string[];
  /** Clamped to [1, MAX_PAGE_SIZE]; defaults to DEFAULT_PAGE_SIZE. */
  pageSize?: number;
  /** Opaque cursor from a previous page's nextCursor. */
  cursor?: string;
}

export interface FacetCount {
  value: string;
  label: string;
  count: number;
  selected: boolean;
}

export interface CatalogSearchResult {
  items: Product[];
  /** Total rows matching query + both facets (not just this page). */
  total: number;
  pageSize: number;
  /** Present only when another page exists; absent on the last page. */
  nextCursor?: string;
  facets: {
    categories: FacetCount[];
    priceBuckets: FacetCount[];
  };
}

export type CatalogSearchOutcome =
  | { ok: true; result: CatalogSearchResult }
  | { ok: false; error: "INVALID_CURSOR" | "CURSOR_STALE" | "UNKNOWN_PRICE_BUCKET" };

/** Lowercase, strip diacritics, split on anything non-alphanumeric. */
export function tokenize(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function tokenScore(queryToken: string, nameTokens: string[], descriptionTokens: string[]): number {
  if (nameTokens.includes(queryToken)) return 10;
  if (nameTokens.some((t) => t.startsWith(queryToken))) return 6;
  if (descriptionTokens.includes(queryToken)) return 3;
  if (descriptionTokens.some((t) => t.startsWith(queryToken))) return 1;
  return 0;
}

/** Score of a product for the query tokens, or null when any token misses. */
function relevance(product: Product, queryTokens: string[]): number | null {
  if (queryTokens.length === 0) return 0;
  const nameTokens = tokenize(product.name);
  const descriptionTokens = tokenize(product.description);
  let score = 0;
  for (const token of queryTokens) {
    const s = tokenScore(token, nameTokens, descriptionTokens);
    if (s === 0) return null;
    score += s;
  }
  return score;
}

export function priceBucketOf(priceCents: number): PriceBucketId {
  const bucket = PRICE_BUCKETS.find((b) => priceCents >= b.minCents && priceCents <= b.maxCents);
  // Buckets tile [0, ∞), so this is unreachable for non-negative prices.
  return (bucket ?? PRICE_BUCKETS[PRICE_BUCKETS.length - 1]).id;
}

/** FNV-1a 32-bit, hex. Integrity/fingerprinting only — not a MAC. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function catalogFingerprint(products: Product[]): string {
  const rows = [...products]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((p) => [p.id, p.name, p.description, p.category, p.priceCents].join("|"));
  return fingerprint(rows.join("\n"));
}

function queryFingerprint(queryTokens: string[], categories: string[], priceBuckets: string[]): string {
  return fingerprint(
    [queryTokens.join(" "), [...categories].sort().join(","), [...priceBuckets].sort().join(",")].join("\n"),
  );
}

interface CursorPayload {
  v: 1;
  score: number;
  name: string;
  id: string;
  catalog: string;
  query: string;
}

function encodeCursor(payload: CursorPayload): string {
  const body = JSON.stringify(payload);
  const sealed = JSON.stringify({ ...payload, check: fingerprint(body) });
  // base64url without Buffer so the same code runs in the browser bundle.
  const binary = Array.from(new TextEncoder().encode(sealed), (b) => String.fromCharCode(b)).join("");
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): CursorPayload | null {
  try {
    const base64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<CursorPayload> & { check?: string };
    if (
      parsed.v !== 1 ||
      typeof parsed.score !== "number" ||
      typeof parsed.name !== "string" ||
      typeof parsed.id !== "string" ||
      typeof parsed.catalog !== "string" ||
      typeof parsed.query !== "string" ||
      typeof parsed.check !== "string"
    ) {
      return null;
    }
    const payload: CursorPayload = {
      v: 1,
      score: parsed.score,
      name: parsed.name,
      id: parsed.id,
      catalog: parsed.catalog,
      query: parsed.query,
    };
    if (fingerprint(JSON.stringify(payload)) !== parsed.check) return null;
    return payload;
  } catch {
    return null;
  }
}

interface Scored {
  product: Product;
  score: number;
}

/** Total order: score desc, name asc, id asc. Negative = a before b. */
function compareScored(a: Scored, b: Scored): number {
  if (a.score !== b.score) return b.score - a.score;
  const byName = a.product.name.localeCompare(b.product.name);
  if (byName !== 0) return byName;
  return a.product.id.localeCompare(b.product.id);
}

export function searchCatalog(products: Product[], query: CatalogQuery = {}): CatalogSearchOutcome {
  const queryTokens = tokenize(query.q ?? "");
  const categories = [...new Set(query.categories ?? [])];
  const priceBuckets = [...new Set(query.priceBuckets ?? [])];
  const knownBuckets = new Set<string>(PRICE_BUCKETS.map((b) => b.id));
  if (priceBuckets.some((b) => !knownBuckets.has(b))) {
    return { ok: false, error: "UNKNOWN_PRICE_BUCKET" };
  }
  const requestedSize =
    query.pageSize === undefined || Number.isNaN(query.pageSize) ? DEFAULT_PAGE_SIZE : Math.floor(query.pageSize);
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, requestedSize));

  const catalog = catalogFingerprint(products);
  const queryPrint = queryFingerprint(queryTokens, categories, priceBuckets);

  let after: CursorPayload | null = null;
  if (query.cursor !== undefined) {
    after = decodeCursor(query.cursor);
    if (!after) return { ok: false, error: "INVALID_CURSOR" };
    if (after.catalog !== catalog || after.query !== queryPrint) {
      return { ok: false, error: "CURSOR_STALE" };
    }
  }

  const matched: Scored[] = [];
  for (const product of products) {
    const score = relevance(product, queryTokens);
    if (score !== null) matched.push({ product, score });
  }
  const inCategories = (s: Scored) => categories.length === 0 || categories.includes(s.product.category);
  const inBuckets = (s: Scored) =>
    priceBuckets.length === 0 || priceBuckets.includes(priceBucketOf(s.product.priceCents));

  // Each facet counts over query + the other facet, never itself.
  const categoryBase = matched.filter(inBuckets);
  const categoryValues = [...new Set(products.map((p) => p.category))].sort();
  const categoryFacets: FacetCount[] = categoryValues.map((value) => ({
    value,
    label: value,
    count: categoryBase.filter((s) => s.product.category === value).length,
    selected: categories.includes(value),
  }));
  const bucketBase = matched.filter(inCategories);
  const priceFacets: FacetCount[] = PRICE_BUCKETS.map((bucket) => ({
    value: bucket.id,
    label: bucket.label,
    count: bucketBase.filter((s) => priceBucketOf(s.product.priceCents) === bucket.id).length,
    selected: priceBuckets.includes(bucket.id),
  }));

  const filtered = matched.filter((s) => inCategories(s) && inBuckets(s)).sort(compareScored);
  const total = filtered.length;

  let start = 0;
  if (after) {
    const marker: Scored = {
      score: after.score,
      product: { id: after.id, name: after.name } as Product,
    };
    start = filtered.findIndex((s) => compareScored(s, marker) > 0);
    if (start === -1) start = total;
  }
  const page = filtered.slice(start, start + pageSize);
  const hasMore = start + pageSize < total;
  const last = page[page.length - 1];

  return {
    ok: true,
    result: {
      items: page.map((s) => s.product),
      total,
      pageSize,
      ...(hasMore && last
        ? {
            nextCursor: encodeCursor({
              v: 1,
              score: last.score,
              name: last.product.name,
              id: last.product.id,
              catalog,
              query: queryPrint,
            }),
          }
        : {}),
      facets: { categories: categoryFacets, priceBuckets: priceFacets },
    },
  };
}
