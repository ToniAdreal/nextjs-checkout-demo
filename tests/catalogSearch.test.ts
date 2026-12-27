import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_PAGE_SIZE, priceBucketOf, searchCatalog, tokenize } from "@/lib/catalogSearch";
import { PRODUCTS } from "@/lib/products";
import type { Product } from "@/lib/types";

function product(overrides: Partial<Product> & { id: string }): Product {
  return {
    name: overrides.id,
    description: "",
    category: "misc",
    priceCents: 1000,
    stock: 1,
    ...overrides,
  };
}

function ids(outcome: ReturnType<typeof searchCatalog>): string[] {
  if (!outcome.ok) throw new Error(`search failed: ${outcome.error}`);
  return outcome.result.items.map((p) => p.id);
}

describe("tokenize", () => {
  it("lowercases, strips diacritics, and splits on punctuation", () => {
    expect(tokenize("Café—MUG! 350ml")).toEqual(["cafe", "mug", "350ml"]);
    expect(tokenize("  ")).toEqual([]);
  });
});

describe("searchCatalog matching and relevance", () => {
  const catalog = [
    product({ id: "name-exact", name: "Camp Mug", description: "enamel" }),
    product({ id: "name-prefix", name: "Campfire Kit", description: "enamel" }),
    product({ id: "desc-exact", name: "Kettle", description: "for camp mornings" }),
    product({ id: "desc-prefix", name: "Lantern", description: "camping light" }),
    product({ id: "no-match", name: "Notebook", description: "dot grid" }),
  ];

  it("ranks name exact > name prefix > description exact > description prefix", () => {
    expect(ids(searchCatalog(catalog, { q: "camp" }))).toEqual([
      "name-exact",
      "name-prefix",
      "desc-exact",
      "desc-prefix",
    ]);
  });

  it("requires every query token to match (AND), prefix included", () => {
    expect(ids(searchCatalog(catalog, { q: "camp enam" }))).toEqual(["name-exact", "name-prefix"]);
    expect(ids(searchCatalog(catalog, { q: "camp zzz" }))).toEqual([]);
  });

  it("matches the seeded catalog by prefix across name and description", () => {
    expect(ids(searchCatalog(PRODUCTS, { q: "note" }))).toEqual(["sku-notebook"]);
    expect(ids(searchCatalog(PRODUCTS, { q: "vinyl" }))).toEqual(["sku-sticker-pack"]);
  });
});

describe("facets", () => {
  const catalog = [
    product({ id: "a", category: "stationery", priceCents: 500 }),
    product({ id: "b", category: "stationery", priceCents: 1500 }),
    product({ id: "c", category: "kitchen", priceCents: 1500 }),
    product({ id: "d", category: "bags", priceCents: 9000 }),
  ];

  it("counts each facet over the query plus the other facet, not itself", () => {
    const outcome = searchCatalog(catalog, { categories: ["stationery"], priceBuckets: ["10-to-25"] });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.items.map((p) => p.id)).toEqual(["b"]);
    // Category counts see the price filter (b, c in $10–$25) but not the
    // category selection, so kitchen does not collapse to 0.
    expect(outcome.result.facets.categories).toEqual([
      { value: "bags", label: "bags", count: 0, selected: false },
      { value: "kitchen", label: "kitchen", count: 1, selected: false },
      { value: "stationery", label: "stationery", count: 1, selected: true },
    ]);
    // Price counts see the category filter (a under $10, b $10–$25).
    expect(outcome.result.facets.priceBuckets.map((f) => [f.value, f.count, f.selected])).toEqual([
      ["under-10", 1, false],
      ["10-to-25", 1, true],
      ["25-to-100", 0, false],
      ["100-plus", 0, false],
    ]);
  });

  it("rejects an unknown price bucket by name", () => {
    expect(searchCatalog(catalog, { priceBuckets: ["cheap"] })).toEqual({
      ok: false,
      error: "UNKNOWN_PRICE_BUCKET",
    });
  });

  it("assigns bucket boundaries inclusively at the low end", () => {
    expect(priceBucketOf(999)).toBe("under-10");
    expect(priceBucketOf(1000)).toBe("10-to-25");
    expect(priceBucketOf(2499)).toBe("10-to-25");
    expect(priceBucketOf(2500)).toBe("25-to-100");
    expect(priceBucketOf(10000)).toBe("100-plus");
  });
});

describe("cursor pagination", () => {
  // Same name and score for every row: only the id tie-break orders them,
  // so a cursor without the id would repeat or skip rows here.
  const catalog = ["e", "c", "a", "d", "b"].map((id) => product({ id, name: "Mug" }));

  it("traverses every row exactly once, last page has no nextCursor", () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const outcome = searchCatalog(catalog, { q: "mug", pageSize: 2, cursor });
      if (!outcome.ok) throw new Error(outcome.error);
      expect(outcome.result.total).toBe(5);
      seen.push(...outcome.result.items.map((p) => p.id));
      cursor = outcome.result.nextCursor;
      pages += 1;
    } while (cursor !== undefined);
    expect(seen).toEqual(["a", "b", "c", "d", "e"]);
    expect(pages).toBe(3);
  });

  it("clamps pageSize into [1, MAX_PAGE_SIZE]", () => {
    const big = searchCatalog(catalog, { pageSize: 9999 });
    const zero = searchCatalog(catalog, { pageSize: 0 });
    if (!big.ok || !zero.ok) throw new Error("search failed");
    expect(big.result.pageSize).toBe(MAX_PAGE_SIZE);
    expect(zero.result.pageSize).toBe(1);
    expect(zero.result.items).toHaveLength(1);
  });

  it("rejects malformed and tampered cursors", () => {
    expect(searchCatalog(catalog, { cursor: "not-a-cursor!!" })).toEqual({
      ok: false,
      error: "INVALID_CURSOR",
    });
    const first = searchCatalog(catalog, { q: "mug", pageSize: 2 });
    if (!first.ok || !first.result.nextCursor) throw new Error("expected a nextCursor");
    const cursor = first.result.nextCursor;
    const mid = Math.floor(cursor.length / 2);
    const tampered = cursor.slice(0, mid) + (cursor[mid] === "A" ? "B" : "A") + cursor.slice(mid + 1);
    expect(searchCatalog(catalog, { q: "mug", pageSize: 2, cursor: tampered })).toEqual({
      ok: false,
      error: "INVALID_CURSOR",
    });
  });

  it("names a cursor stale when the catalog or the query changed", () => {
    const first = searchCatalog(catalog, { q: "mug", pageSize: 2 });
    if (!first.ok || !first.result.nextCursor) throw new Error("expected a nextCursor");
    const cursor = first.result.nextCursor;

    const changedCatalog = catalog.map((p) => (p.id === "a" ? { ...p, priceCents: 2000 } : p));
    expect(searchCatalog(changedCatalog, { q: "mug", pageSize: 2, cursor })).toEqual({
      ok: false,
      error: "CURSOR_STALE",
    });
    expect(searchCatalog(catalog, { q: "kettle", pageSize: 2, cursor })).toEqual({
      ok: false,
      error: "CURSOR_STALE",
    });
  });
});

describe("GET /api/products", () => {
  it("serves search, facets, availability, and cursor pages; names cursor errors", async () => {
    process.env.CHECKOUT_DEMO_DATA = path.join(mkdtempSync(path.join(tmpdir(), "catalog-")), "store.json");
    const { GET } = await import("@/app/api/products/route");

    const search = await GET(new Request("http://demo.test/api/products?q=mug"));
    expect(search.status).toBe(200);
    const searchBody = await search.json();
    expect(searchBody.products.map((p: Product) => p.id)).toEqual(["sku-mug"]);
    expect(searchBody.products[0].availability.available).toBe(12);
    expect(searchBody.total).toBe(1);
    expect(searchBody.facets.categories).toContainEqual({
      value: "kitchen",
      label: "kitchen",
      count: 1,
      selected: false,
    });

    const page1 = await (await GET(new Request("http://demo.test/api/products?pageSize=2"))).json();
    expect(page1.products).toHaveLength(2);
    expect(page1.nextCursor).toBeTypeOf("string");
    const page2 = await (
      await GET(new Request(`http://demo.test/api/products?pageSize=2&cursor=${page1.nextCursor}`))
    ).json();
    const union = [...page1.products, ...page2.products].map((p: Product) => p.id);
    expect(new Set(union).size).toBe(4);
    expect(page2.nextCursor).toBeUndefined();

    const bad = await GET(new Request("http://demo.test/api/products?cursor=garbage"));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ ok: false, error: "INVALID_CURSOR" });
  });
});
