import type { Product } from "./types";

export const PRODUCTS: Product[] = [
  { id: "sku-notebook", name: "Field Notebook", description: "Dot-grid pocket notebook, 96 pages.", priceCents: 1299, stock: 25 },
  { id: "sku-mug", name: "Enamel Mug", description: "350 ml enamel camp mug.", priceCents: 1899, stock: 12 },
  { id: "sku-backpack", name: "Day Backpack", description: "18 L pack with laptop sleeve.", priceCents: 8900, stock: 5 },
  { id: "sku-sticker-pack", name: "Sticker Pack", description: "Six vinyl stickers.", priceCents: 499, stock: 100 },
];

export function findProduct(id: string): Product | undefined {
  return PRODUCTS.find((p) => p.id === id);
}

export function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
