import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { unpricedBreakdown } from "./pricing";
import { PRODUCTS } from "./products";
import type { StoreData } from "./types";

function seedInventory(): Record<string, number> {
  return Object.fromEntries(PRODUCTS.map((p) => [p.id, p.stock]));
}

/**
 * JSON-file store for the demo. Writes go to a temp file then rename over the
 * target, so a crash mid-write cannot leave a torn JSON document. This is a
 * demo boundary (single process, no locking) — not a production database.
 */
export class JsonStore {
  private data: StoreData;
  private readonly filePath: string | null;

  /** Pass `null` for a pure in-memory store (tests). */
  constructor(filePath: string | null) {
    this.filePath = filePath;
    this.data = this.load();
  }

  private load(): StoreData {
    if (this.filePath && existsSync(this.filePath)) {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<StoreData>;
      return {
        users: parsed.users ?? [],
        sessions: parsed.sessions ?? [],
        // Orders written before reservations existed load with no hold, and
        // orders written before the refund ledger existed get one synthesized
        // full-refund entry when they were already REFUNDED, so derived
        // refund totals stay correct after the upgrade.
        orders: (parsed.orders ?? []).map((o) => ({
          ...o,
          giftCardId: o.giftCardId ?? null,
          // Orders written before fraud-velocity checks existed were never screened.
          fraud: o.fraud ?? null,
          // Orders written before price locking existed capture at their
          // recorded total with no lock evaluation.
          priceLock: o.priceLock ?? null,
          giftCardLast4: o.giftCardLast4 ?? null,
          // Orders written before fulfillment existed start UNFULFILLED.
          fulfillment: o.fulfillment ?? {
            status: "UNFULFILLED" as const,
            carrier: null,
            trackingNumber: null,
            shippedAt: null,
            deliveredAt: null,
            history: [],
          },
          // Orders written before pricing breakdowns existed were charged
          // the plain subtotal; synthesize the matching zeroed breakdown.
          pricing: o.pricing
            ? {
                ...o.pricing,
                giftCardCents: o.pricing.giftCardCents ?? 0,
                cardCents: o.pricing.cardCents ?? o.pricing.totalCents - (o.pricing.giftCardCents ?? 0),
              }
            : unpricedBreakdown(o.lines),
          reservation: o.reservation ?? null,
          refunds: (
            o.refunds ??
            (o.status === "REFUNDED" && o.refundRef
              ? [
                  {
                    id: `rfd_legacy_${o.refundRef}`,
                    lines: o.lines.map((l) => ({
                      productId: l.productId,
                      quantity: l.quantity,
                      amountCents: l.unitPriceCents * l.quantity,
                    })),
                    amountCents: o.totalCents,
                    reason: "OTHER" as const,
                    refundRef: o.refundRef,
                    idempotencyKey: `legacy:${o.refundRef}`,
                    giftCardCents: 0,
                    cardCents: o.totalCents,
                    returnPath: false,
                    createdAt: o.updatedAt,
                  },
                ]
              : [])
          ).map((r) => ({
            ...r,
            giftCardCents: r.giftCardCents ?? 0,
            cardCents: r.cardCents ?? r.amountCents - (r.giftCardCents ?? 0),
            returnPath: r.returnPath ?? false,
          })),
        })),
        giftCards: parsed.giftCards ?? [],
        inventory: { ...seedInventory(), ...(parsed.inventory ?? {}) },
        // Stores written before wishlists existed start with none.
        wishlists: parsed.wishlists ?? {},
        // Stores written before returns existed start with none.
        returns: parsed.returns ?? [],
        // Stores written before loyalty existed start with none.
        loyalty: parsed.loyalty ?? {},
        // Stores written before subscriptions existed start with none.
        subscriptions: parsed.subscriptions ?? [],
        // Stores written before fraud-velocity checks existed start with no attempts.
        fraudAttempts: parsed.fraudAttempts ?? [],
      };
    }
    return { users: [], sessions: [], orders: [], giftCards: [], inventory: seedInventory(), wishlists: {}, returns: [], loyalty: {}, subscriptions: [], fraudAttempts: [] };
  }

  /** Read-only view; mutate via `update` so changes persist. */
  read(): Readonly<StoreData> {
    return this.data;
  }

  update<T>(fn: (data: StoreData) => T): T {
    const result = fn(this.data);
    this.persist();
    return result;
  }

  private persist(): void {
    if (!this.filePath) return;
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.filePath);
  }
}

let singleton: JsonStore | null = null;

/** Process-wide store used by route handlers. Path overridable for tests. */
export function getStore(): JsonStore {
  if (!singleton) {
    const file = process.env.CHECKOUT_DEMO_DATA ?? path.join(process.cwd(), "data", "store.json");
    singleton = new JsonStore(file);
  }
  return singleton;
}
