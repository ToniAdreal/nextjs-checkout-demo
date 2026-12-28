import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import { PRODUCTS } from "@/lib/products";
import { JsonStore } from "@/lib/store";
import type { Product } from "@/lib/types";
import {
  addToWishlist,
  listWishlist,
  mergeWishlist,
  moveWishlistToCart,
  removeFromWishlist,
} from "@/lib/wishlist";

const GUEST = "guest_anon1234";
const OTHER_GUEST = "guest_anon9876";
const T1 = new Date("2026-12-01T10:00:00.000Z");
const T2 = new Date("2026-12-02T10:00:00.000Z");
const T3 = new Date("2026-12-03T10:00:00.000Z");

function priced(id: string, priceCents: number, extra: Partial<Product> = {}): Product[] {
  return PRODUCTS.map((p) => (p.id === id ? { ...p, priceCents, ...extra } : p));
}

function accountId(store: JsonStore): string {
  const result = registerUser(store, "shopper@example.com", "correct horse battery");
  if (!result.ok) throw new Error(result.error);
  return result.user.id;
}

describe("wishlist add/list/remove", () => {
  it("snapshots the price and save time at save time", () => {
    const store = new JsonStore(null);
    const added = addToWishlist(store, GUEST, "sku-mug", { now: T1 });
    expect(added).toEqual({
      ok: true,
      outcome: "added",
      entry: { productId: "sku-mug", priceAtSaveCents: 1899, savedAt: T1.toISOString() },
    });
    const list = listWishlist(store, GUEST);
    expect(list.ok && list.items).toHaveLength(1);
    expect(list.ok && list.items[0]).toMatchObject({
      name: "Enamel Mug",
      currentPriceCents: 1899,
      status: "available",
      priceDropped: false,
      dropCents: 0,
      dropPercent: 0,
    });
  });

  it("duplicate add is idempotent and keeps the original snapshot", () => {
    const store = new JsonStore(null);
    addToWishlist(store, GUEST, "sku-mug", { now: T1 });
    // Price moved before the second save; the first snapshot must survive.
    const again = addToWishlist(store, GUEST, "sku-mug", { now: T2, catalog: priced("sku-mug", 1499) });
    expect(again).toMatchObject({
      ok: true,
      outcome: "already_saved",
      entry: { priceAtSaveCents: 1899, savedAt: T1.toISOString() },
    });
    const list = listWishlist(store, GUEST);
    expect(list.ok && list.items).toHaveLength(1);
  });

  it("refuses unknown and discontinued products by name, allows out of stock", () => {
    const store = new JsonStore(null);
    expect(addToWishlist(store, GUEST, "sku-nope")).toEqual({ ok: false, error: "UNKNOWN_PRODUCT" });
    expect(
      addToWishlist(store, GUEST, "sku-mug", { catalog: priced("sku-mug", 1899, { discontinued: true }) }),
    ).toEqual({ ok: false, error: "PRODUCT_DISCONTINUED" });
    expect(addToWishlist(store, GUEST, "sku-mug", { catalog: priced("sku-mug", 1899, { stock: 0 }) })).toMatchObject({
      ok: true,
      outcome: "added",
    });
  });

  it("remove reports removed vs not_present", () => {
    const store = new JsonStore(null);
    addToWishlist(store, GUEST, "sku-mug", { now: T1 });
    expect(removeFromWishlist(store, GUEST, "sku-mug")).toEqual({ ok: true, outcome: "removed" });
    expect(removeFromWishlist(store, GUEST, "sku-mug")).toEqual({ ok: true, outcome: "not_present" });
  });
});

describe("wishlist price-drop flags", () => {
  it("flags a drop with amount and pinned percent, recomputed per list", () => {
    const store = new JsonStore(null);
    addToWishlist(store, GUEST, "sku-mug", { now: T1 }); // saved at 1899
    const dropped = listWishlist(store, GUEST, { catalog: priced("sku-mug", 1519) });
    // 380 off 1899 = 20.01…% -> 20.0 at one decimal, half-up.
    expect(dropped.ok && dropped.items[0]).toMatchObject({
      status: "price_dropped",
      priceDropped: true,
      currentPriceCents: 1519,
      dropCents: 380,
      dropPercent: 20.0,
    });
    // A further drop recomputes from the same snapshot: 899 off = 47.3%.
    const further = listWishlist(store, GUEST, { catalog: priced("sku-mug", 1000) });
    expect(further.ok && further.items[0]).toMatchObject({ dropCents: 899, dropPercent: 47.3 });
  });

  it("does not flag equal or increased prices", () => {
    const store = new JsonStore(null);
    addToWishlist(store, GUEST, "sku-mug", { now: T1 });
    for (const price of [1899, 2199]) {
      const list = listWishlist(store, GUEST, { catalog: priced("sku-mug", price) });
      expect(list.ok && list.items[0]).toMatchObject({
        status: "available",
        priceDropped: false,
        dropCents: 0,
        dropPercent: 0,
        currentPriceCents: price,
      });
    }
  });

  it("keeps entries whose product left the catalog as named unavailable", () => {
    const store = new JsonStore(null);
    addToWishlist(store, GUEST, "sku-mug", { now: T1 });
    addToWishlist(store, GUEST, "sku-notebook", { now: T2 });
    const withoutMug = PRODUCTS.filter((p) => p.id !== "sku-mug");
    const list = listWishlist(store, GUEST, { catalog: withoutMug });
    expect(list.ok && list.items).toHaveLength(2);
    expect(list.ok && list.items[0]).toMatchObject({
      productId: "sku-mug",
      name: null,
      currentPriceCents: null,
      status: "unavailable",
      unavailableReason: "removed_from_catalog",
      priceDropped: false,
    });
    const discontinued = listWishlist(store, GUEST, {
      catalog: priced("sku-mug", 1899, { discontinued: true }),
    });
    expect(discontinued.ok && discontinued.items[0]).toMatchObject({
      status: "unavailable",
      unavailableReason: "discontinued",
    });
  });
});

describe("guest-to-account merge", () => {
  it("unions by product, keeps the earlier snapshot on conflict, clears the guest", () => {
    const store = new JsonStore(null);
    const account = accountId(store);
    // Guest saved the mug first at 1899; the account saved it later at 1699.
    addToWishlist(store, GUEST, "sku-mug", { now: T1 });
    addToWishlist(store, GUEST, "sku-notebook", { now: T2 });
    addToWishlist(store, account, "sku-mug", { now: T3, catalog: priced("sku-mug", 1699) });
    addToWishlist(store, account, "sku-backpack", { now: T3 });

    const merged = mergeWishlist(store, GUEST, account);
    expect(merged).toMatchObject({ ok: true, added: 1, kept: 1, total: 3 });
    const list = listWishlist(store, account);
    const mug = list.ok ? list.items.find((i) => i.productId === "sku-mug") : undefined;
    // Earlier guest save wins: snapshot 1899 at T1, not the account's 1699.
    expect(mug).toMatchObject({ priceAtSaveCents: 1899, savedAt: T1.toISOString() });
    expect(list.ok && list.items.map((i) => i.productId).sort()).toEqual([
      "sku-backpack",
      "sku-mug",
      "sku-notebook",
    ]);
    // Guest list is cleared; a replayed merge is a no-op.
    const guestList = listWishlist(store, GUEST);
    expect(guestList.ok && guestList.items).toEqual([]);
    expect(mergeWishlist(store, GUEST, account)).toMatchObject({ ok: true, added: 0, kept: 0, total: 3 });
  });

  it("keeps the account entry when the account saved earlier", () => {
    const store = new JsonStore(null);
    const account = accountId(store);
    addToWishlist(store, account, "sku-mug", { now: T1 }); // 1899 at T1
    addToWishlist(store, GUEST, "sku-mug", { now: T2, catalog: priced("sku-mug", 1499) });
    expect(mergeWishlist(store, GUEST, account)).toMatchObject({ ok: true, added: 0, kept: 1, total: 1 });
    const list = listWishlist(store, account);
    expect(list.ok && list.items[0]).toMatchObject({
      priceAtSaveCents: 1899,
      savedAt: T1.toISOString(),
    });
  });

  it("refuses malformed merges and unknown accounts", () => {
    const store = new JsonStore(null);
    const account = accountId(store);
    expect(mergeWishlist(store, account, account)).toEqual({ ok: false, error: "INVALID_MERGE" });
    expect(mergeWishlist(store, GUEST, GUEST)).toEqual({ ok: false, error: "INVALID_MERGE" });
    expect(mergeWishlist(store, GUEST, "usr_doesnotexist")).toEqual({
      ok: false,
      error: "UNKNOWN_OWNER",
    });
  });
});

describe("wishlist move-to-cart", () => {
  it("moves the entry into the cart atomically", () => {
    const store = new JsonStore(null);
    addToWishlist(store, GUEST, "sku-mug", { now: T1 });
    const moved = moveWishlistToCart(store, GUEST, "sku-mug", [{ productId: "sku-mug", quantity: 1 }]);
    expect(moved).toMatchObject({ ok: true, cart: [{ productId: "sku-mug", quantity: 2 }] });
    const list = listWishlist(store, GUEST);
    expect(list.ok && list.items).toEqual([]);
    expect(moveWishlistToCart(store, GUEST, "sku-mug", [])).toEqual({
      ok: false,
      error: "NOT_IN_WISHLIST",
    });
  });

  it("out of stock refuses by name and keeps the entry", () => {
    const store = new JsonStore(null);
    addToWishlist(store, GUEST, "sku-backpack", { now: T1 });
    store.update((data) => {
      data.inventory["sku-backpack"] = 0;
    });
    expect(moveWishlistToCart(store, GUEST, "sku-backpack", [])).toEqual({
      ok: false,
      error: "OUT_OF_STOCK",
    });
    const list = listWishlist(store, GUEST);
    expect(list.ok && list.items.map((i) => i.productId)).toEqual(["sku-backpack"]);
  });

  it("discontinued and removed products refuse by name and keep the entry", () => {
    const store = new JsonStore(null);
    addToWishlist(store, GUEST, "sku-mug", { now: T1 });
    expect(
      moveWishlistToCart(store, GUEST, "sku-mug", [], {
        catalog: priced("sku-mug", 1899, { discontinued: true }),
      }),
    ).toEqual({ ok: false, error: "PRODUCT_DISCONTINUED" });
    expect(
      moveWishlistToCart(store, GUEST, "sku-mug", [], {
        catalog: PRODUCTS.filter((p) => p.id !== "sku-mug"),
      }),
    ).toEqual({ ok: false, error: "PRODUCT_UNAVAILABLE" });
    const list = listWishlist(store, GUEST);
    expect(list.ok && list.items).toHaveLength(1);
  });
});

describe("wishlist owner isolation", () => {
  it("one owner cannot read or mutate another owner's list", () => {
    const store = new JsonStore(null);
    const account = accountId(store);
    addToWishlist(store, GUEST, "sku-mug", { now: T1 });
    const other = listWishlist(store, OTHER_GUEST);
    expect(other.ok && other.items).toEqual([]);
    const accountList = listWishlist(store, account);
    expect(accountList.ok && accountList.items).toEqual([]);
    // Mutations name their owner: removing/moving as someone else is a no-op
    // on the victim's list.
    expect(removeFromWishlist(store, OTHER_GUEST, "sku-mug")).toEqual({
      ok: true,
      outcome: "not_present",
    });
    expect(moveWishlistToCart(store, account, "sku-mug", [])).toEqual({
      ok: false,
      error: "NOT_IN_WISHLIST",
    });
    const mine = listWishlist(store, GUEST);
    expect(mine.ok && mine.items.map((i) => i.productId)).toEqual(["sku-mug"]);
  });

  it("unknown owners fail closed on every operation", () => {
    const store = new JsonStore(null);
    for (const owner of ["", "shopper@example.com", "usr_doesnotexist", "guest_!bad"]) {
      expect(addToWishlist(store, owner, "sku-mug")).toEqual({ ok: false, error: "UNKNOWN_OWNER" });
      expect(listWishlist(store, owner)).toEqual({ ok: false, error: "UNKNOWN_OWNER" });
      expect(removeFromWishlist(store, owner, "sku-mug")).toEqual({
        ok: false,
        error: "UNKNOWN_OWNER",
      });
      expect(moveWishlistToCart(store, owner, "sku-mug", [])).toEqual({
        ok: false,
        error: "UNKNOWN_OWNER",
      });
    }
    expect(store.read().wishlists).toEqual({});
  });
});
