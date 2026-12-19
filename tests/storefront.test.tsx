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
    expect(screen.getByText(/Total: \$37\.98/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check out" })).toBeInTheDocument();
  });

  it("shows login/register links when signed out", async () => {
    render(<Storefront />);
    expect(screen.getByRole("link", { name: "Log in" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Register" })).toBeInTheDocument();
  });
});
