import { addToCart } from "./cart";
import { inventorySnapshot } from "./checkout";
import { PRODUCTS } from "./products";
import type { JsonStore } from "./store";
import type { CartItem, Product, StoreData, WishlistEntry } from "./types";

/**
 * Wishlists with guest-to-account merge and price-drop flags, demo scope.
 *
 * - A wishlist is keyed by owner id: `guest_…` for an anonymous shopper
 *   (the id is minted client-side and kept in localStorage) or `usr_…`
 *   for a signed-in account. Owners are isolated: every operation names
 *   exactly one owner and can only read or mutate that owner's list.
 *   A malformed owner id, or an account id with no such user, is refused
 *   as UNKNOWN_OWNER (fail-closed) instead of silently creating a list.
 * - Each entry snapshots the catalog price at save time (integer cents).
 *   The list view compares that snapshot with the current catalog price:
 *   a lower current price is flagged as a drop with the amount and the
 *   percent (one decimal, half-up, integer math). Equal or higher prices
 *   are not flagged. A product that left the catalog (or was discontinued)
 *   reads as `unavailable` and the entry is retained, not dropped.
 * - On login the guest list merges into the account list: union by
 *   product, and on a conflict the EARLIER save (with its price snapshot)
 *   wins, so merging never rewrites the price the shopper first saved at.
 *   The guest list is cleared after a successful merge.
 * - Move-to-cart is atomic within one store update: the entry leaves the
 *   wishlist only when the product can actually be bought. Out of stock,
 *   discontinued, or removed-from-catalog products are refused by name
 *   and the entry (and the cart) are left untouched.
 *
 * Honest boundary: wishlists live in the same single-process JSON store
 * as everything else — no cross-device sync, and a guest id is a bearer
 * identifier (whoever presents it owns that guest list), which is why
 * merging into an account requires a signed-in session server-side.
 */

export type WishlistError =
  | "UNKNOWN_OWNER"
  | "UNKNOWN_PRODUCT"
  | "PRODUCT_DISCONTINUED"
  | "PRODUCT_UNAVAILABLE"
  | "OUT_OF_STOCK"
  | "NOT_IN_WISHLIST"
  | "INVALID_MERGE";

export interface WishlistOptions {
  /** Catalog to price/validate against; defaults to the demo catalog. */
  catalog?: Product[];
  /** Injectable clock for deterministic saves in tests. */
  now?: Date;
  /**
   * Live availability lookup for move-to-cart. Defaults to the store's
   * inventory (on-hand minus active reservations) for catalog products,
   * falling back to the catalog seed stock for products the store has
   * never stocked.
   */
  availableFor?: (productId: string) => number;
}

const GUEST_ID = /^guest_[A-Za-z0-9_-]{4,64}$/;
const ACCOUNT_ID = /^usr_[A-Za-z0-9_-]{4,64}$/;

/** A guest owner is any well-formed guest id; an account owner must exist. */
function ownerKnown(data: StoreData, ownerId: string): boolean {
  if (GUEST_ID.test(ownerId)) return true;
  if (ACCOUNT_ID.test(ownerId)) return data.users.some((u) => u.id === ownerId);
  return false;
}

function catalogOf(options: WishlistOptions): Product[] {
  return options.catalog ?? PRODUCTS;
}

export type AddToWishlistResult =
  | { ok: true; outcome: "added" | "already_saved"; entry: WishlistEntry }
  | { ok: false; error: WishlistError };

/**
 * Save a product to an owner's wishlist, snapshotting the current price.
 * Adding a product that is already saved is idempotent: the original
 * snapshot and save time are kept and the outcome says `already_saved`.
 * Out-of-stock products may be saved (that is the point of a wishlist);
 * unknown or discontinued products are refused by name.
 */
export function addToWishlist(
  store: JsonStore,
  ownerId: string,
  productId: string,
  options: WishlistOptions = {},
): AddToWishlistResult {
  const product = catalogOf(options).find((p) => p.id === productId);
  return store.update((data) => {
    if (!ownerKnown(data, ownerId)) return { ok: false, error: "UNKNOWN_OWNER" } as const;
    if (!product) return { ok: false, error: "UNKNOWN_PRODUCT" } as const;
    if (product.discontinued) return { ok: false, error: "PRODUCT_DISCONTINUED" } as const;
    const list = (data.wishlists[ownerId] ??= []);
    const existing = list.find((e) => e.productId === productId);
    if (existing) return { ok: true, outcome: "already_saved", entry: { ...existing } } as const;
    const entry: WishlistEntry = {
      productId,
      priceAtSaveCents: product.priceCents,
      savedAt: (options.now ?? new Date()).toISOString(),
    };
    list.push(entry);
    return { ok: true, outcome: "added", entry: { ...entry } } as const;
  });
}

export type RemoveFromWishlistResult =
  | { ok: true; outcome: "removed" | "not_present" }
  | { ok: false; error: WishlistError };

export function removeFromWishlist(
  store: JsonStore,
  ownerId: string,
  productId: string,
): RemoveFromWishlistResult {
  return store.update((data) => {
    if (!ownerKnown(data, ownerId)) return { ok: false, error: "UNKNOWN_OWNER" } as const;
    const list = data.wishlists[ownerId] ?? [];
    const next = list.filter((e) => e.productId !== productId);
    if (next.length === list.length) return { ok: true, outcome: "not_present" } as const;
    data.wishlists[ownerId] = next;
    return { ok: true, outcome: "removed" } as const;
  });
}

export type WishlistItemStatus = "available" | "price_dropped" | "unavailable";

/** One wishlist row as the shopper sees it, priced against today's catalog. */
export interface WishlistItemView {
  productId: string;
  /** Catalog name, or null when the product left the catalog. */
  name: string | null;
  savedAt: string;
  priceAtSaveCents: number;
  /** Current catalog price, or null when unavailable. */
  currentPriceCents: number | null;
  status: WishlistItemStatus;
  /** Why the item is unavailable; null otherwise. */
  unavailableReason: "removed_from_catalog" | "discontinued" | null;
  priceDropped: boolean;
  /** Snapshot minus current price when dropped; 0 otherwise. */
  dropCents: number;
  /** Drop as a percent of the snapshot, one decimal, half-up; 0 otherwise. */
  dropPercent: number;
}

/**
 * Percent drop with pinned rounding: tenths of a percent are computed in
 * integers as round-half-up(drop * 1000 / snapshot), then scaled by 1/10,
 * so the reported figure never depends on float representation.
 */
function dropPercentOf(dropCents: number, snapshotCents: number): number {
  if (dropCents <= 0 || snapshotCents <= 0) return 0;
  const tenths = Math.floor((dropCents * 1000 * 2 + snapshotCents) / (snapshotCents * 2));
  return tenths / 10;
}

function viewOf(entry: WishlistEntry, catalog: Product[]): WishlistItemView {
  const product = catalog.find((p) => p.id === entry.productId);
  const base = {
    productId: entry.productId,
    savedAt: entry.savedAt,
    priceAtSaveCents: entry.priceAtSaveCents,
  };
  if (!product || product.discontinued) {
    return {
      ...base,
      name: product?.name ?? null,
      currentPriceCents: null,
      status: "unavailable",
      unavailableReason: product ? "discontinued" : "removed_from_catalog",
      priceDropped: false,
      dropCents: 0,
      dropPercent: 0,
    };
  }
  const dropCents = Math.max(0, entry.priceAtSaveCents - product.priceCents);
  const priceDropped = dropCents > 0;
  return {
    ...base,
    name: product.name,
    currentPriceCents: product.priceCents,
    status: priceDropped ? "price_dropped" : "available",
    unavailableReason: null,
    priceDropped,
    dropCents,
    dropPercent: dropPercentOf(dropCents, entry.priceAtSaveCents),
  };
}

export type ListWishlistResult =
  | { ok: true; items: WishlistItemView[] }
  | { ok: false; error: WishlistError };

/** The owner's list, oldest save first, with price-drop flags recomputed. */
export function listWishlist(
  store: JsonStore,
  ownerId: string,
  options: WishlistOptions = {},
): ListWishlistResult {
  const data = store.read();
  if (!ownerKnown(data, ownerId)) return { ok: false, error: "UNKNOWN_OWNER" };
  const catalog = catalogOf(options);
  const items = [...(data.wishlists[ownerId] ?? [])]
    .sort((a, b) => a.savedAt.localeCompare(b.savedAt) || a.productId.localeCompare(b.productId))
    .map((entry) => viewOf(entry, catalog));
  return { ok: true, items };
}

export type MergeWishlistResult =
  | {
      ok: true;
      /** Guest-only products added to the account list. */
      added: number;
      /** Conflicts resolved by keeping the earlier save and its snapshot. */
      kept: number;
      /** Account list size after the merge. */
      total: number;
      items: WishlistItemView[];
    }
  | { ok: false; error: WishlistError };

/**
 * Guest-to-account merge on login. Union by product id; when both lists
 * hold the same product the earlier `savedAt` (and its price snapshot)
 * is kept, whichever side it came from. The guest list is cleared, so a
 * replayed merge adds nothing. Merging anything other than a guest list
 * into an existing account is refused as INVALID_MERGE / UNKNOWN_OWNER.
 */
export function mergeWishlist(
  store: JsonStore,
  guestId: string,
  accountId: string,
  options: WishlistOptions = {},
): MergeWishlistResult {
  const catalog = catalogOf(options);
  return store.update((data) => {
    if (!GUEST_ID.test(guestId) || !ACCOUNT_ID.test(accountId)) {
      return { ok: false, error: "INVALID_MERGE" } as const;
    }
    if (!ownerKnown(data, accountId)) return { ok: false, error: "UNKNOWN_OWNER" } as const;
    const guestList = data.wishlists[guestId] ?? [];
    const accountList = (data.wishlists[accountId] ??= []);
    let added = 0;
    let kept = 0;
    for (const guestEntry of guestList) {
      const index = accountList.findIndex((e) => e.productId === guestEntry.productId);
      if (index === -1) {
        accountList.push({ ...guestEntry });
        added += 1;
      } else {
        kept += 1;
        if (guestEntry.savedAt < accountList[index].savedAt) {
          accountList[index] = { ...guestEntry };
        }
      }
    }
    delete data.wishlists[guestId];
    const items = [...accountList]
      .sort((a, b) => a.savedAt.localeCompare(b.savedAt) || a.productId.localeCompare(b.productId))
      .map((entry) => viewOf(entry, catalog));
    return { ok: true, added, kept, total: accountList.length, items } as const;
  });
}

export type MoveToCartResult =
  | { ok: true; cart: CartItem[]; entry: WishlistEntry }
  | { ok: false; error: WishlistError };

/**
 * One-click move-to-cart: removes the entry from the wishlist and adds
 * one unit to the cart (via the shared cart logic) in the same store
 * update. A product that cannot be bought right now — removed from the
 * catalog, discontinued, or out of stock — is refused by name and the
 * wishlist entry is NOT lost; the caller's cart is returned unchanged
 * by virtue of the error result carrying no cart at all.
 */
export function moveWishlistToCart(
  store: JsonStore,
  ownerId: string,
  productId: string,
  cart: CartItem[],
  options: WishlistOptions = {},
): MoveToCartResult {
  const product = catalogOf(options).find((p) => p.id === productId);
  const availableFor =
    options.availableFor ??
    ((id: string) => {
      const level = inventorySnapshot(store, options.now).find((l) => l.productId === id);
      return level ? level.available : (product?.stock ?? 0);
    });
  return store.update((data) => {
    if (!ownerKnown(data, ownerId)) return { ok: false, error: "UNKNOWN_OWNER" } as const;
    const list = data.wishlists[ownerId] ?? [];
    const entry = list.find((e) => e.productId === productId);
    if (!entry) return { ok: false, error: "NOT_IN_WISHLIST" } as const;
    if (!product) return { ok: false, error: "PRODUCT_UNAVAILABLE" } as const;
    if (product.discontinued) return { ok: false, error: "PRODUCT_DISCONTINUED" } as const;
    if (availableFor(productId) <= 0) return { ok: false, error: "OUT_OF_STOCK" } as const;
    data.wishlists[ownerId] = list.filter((e) => e.productId !== productId);
    return { ok: true, cart: addToCart(cart, productId), entry: { ...entry } } as const;
  });
}
