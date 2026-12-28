// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Storefront from "@/components/Storefront";

describe("Storefront", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 401 })),
    );
  });

  it("renders the catalog and adds items to the cart", async () => {
    const user = userEvent.setup();
    render(<Storefront />);
    expect(screen.getByRole("heading", { name: "Products" })).toBeInTheDocument();
    expect(screen.getByText("Enamel Mug")).toBeInTheDocument();
    expect(screen.getByText("$18.99")).toBeInTheDocument();
    expect(screen.getByText("Your cart is empty.")).toBeInTheDocument();

    const addButtons = screen.getAllByRole("button", { name: "Add to cart" });
    await user.click(addButtons[1]); // Enamel Mug
    await user.click(addButtons[1]);

    await waitFor(() => expect(screen.getByText(/Cart \(2\)/)).toBeInTheDocument());
    // Breakdown preview: subtotal $37.98 + CA tax $2.75 + shipping $3.99.
    expect(screen.getByText(/Subtotal: \$37\.98/)).toBeInTheDocument();
    expect(screen.getByText(/Tax \(CA 7\.25%\): \$2\.75/)).toBeInTheDocument();
    expect(screen.getByText(/Shipping: \$3\.99/)).toBeInTheDocument();
    expect(screen.getByText(/Total: \$44\.72/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Promo code/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Gift card/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check balance" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Check out" })).toBeInTheDocument();
  });

  it("searches, filters by facet, and pages the catalog with cursors", async () => {
    const user = userEvent.setup();
    render(<Storefront />);
    // First cursor page (3 of 4, name order); the sticker pack is page two.
    expect(screen.getByText(/Showing 3 of 4 products/)).toBeInTheDocument();
    expect(screen.queryByText("Sticker Pack")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByText("Sticker Pack")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next page" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Previous page" }));
    expect(screen.getByText("Enamel Mug")).toBeInTheDocument();

    // Prefix search narrows to the mug and resets pagination.
    await user.type(screen.getByLabelText(/Search products/), "mug");
    expect(screen.getByText(/Showing 1 of 1 products/)).toBeInTheDocument();
    expect(screen.queryByText("Day Backpack")).not.toBeInTheDocument();
    await user.clear(screen.getByLabelText(/Search products/));

    // Category facet: stationery is the notebook plus the sticker pack.
    await user.click(screen.getByLabelText(/stationery \(2\)/));
    expect(screen.getByText(/Showing 2 of 2 products/)).toBeInTheDocument();
    expect(screen.getByText("Field Notebook")).toBeInTheDocument();
    expect(screen.getByText("Sticker Pack")).toBeInTheDocument();
    expect(screen.queryByText("Enamel Mug")).not.toBeInTheDocument();
  });

  it("saves to the wishlist, shows the price-drop badge, and moves to cart", async () => {
    const user = userEvent.setup();
    let saved = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = String(url);
        if (path.startsWith("/api/wishlist/move-to-cart")) {
          saved = false;
          return new Response(
            JSON.stringify({ ok: true, cart: [{ productId: "sku-mug", quantity: 1 }] }),
            { status: 200 },
          );
        }
        if (path === "/api/wishlist" && init?.method === "POST") {
          saved = true;
          return new Response(JSON.stringify({ ok: true, outcome: "added" }), { status: 201 });
        }
        if (path.startsWith("/api/wishlist")) {
          return new Response(
            JSON.stringify({
              ok: true,
              items: saved
                ? [
                    {
                      productId: "sku-mug",
                      name: "Enamel Mug",
                      savedAt: "2026-12-01T10:00:00.000Z",
                      priceAtSaveCents: 1899,
                      currentPriceCents: 1519,
                      status: "price_dropped",
                      unavailableReason: null,
                      priceDropped: true,
                      dropCents: 380,
                      dropPercent: 20.0,
                    },
                  ]
                : [],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: false }), { status: 401 });
      }),
    );
    render(<Storefront />);
    expect(await screen.findByText(/Your wishlist is empty/)).toBeInTheDocument();
    const saveButtons = screen.getAllByRole("button", { name: "Save to wishlist" });
    await user.click(saveButtons[1]); // Enamel Mug
    expect(await screen.findByText(/Price dropped to \$15\.19/)).toBeInTheDocument();
    expect(screen.getByText(/20\.0% off/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Move to cart" }));
    await waitFor(() => expect(screen.getByText(/Cart \(1\)/)).toBeInTheDocument());
    expect(await screen.findByText(/Your wishlist is empty/)).toBeInTheDocument();
  });

  it("shows login/register links when signed out", async () => {
    render(<Storefront />);
    expect(screen.getByRole("link", { name: "Log in" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Register" })).toBeInTheDocument();
  });
});
