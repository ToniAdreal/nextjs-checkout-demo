import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import { JsonStore } from "@/lib/store";

describe("JsonStore", () => {
  it("persists to disk and reloads", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "checkout-demo-"));
    const file = path.join(dir, "store.json");
    const store = new JsonStore(file);
    registerUser(store, "persist@example.com", "password-123");
    const raw = JSON.parse(readFileSync(file, "utf8")) as { users: unknown[] };
    expect(raw.users).toHaveLength(1);
    const reloaded = new JsonStore(file);
    expect(reloaded.read().users[0].email).toBe("persist@example.com");
  });

  it("in-memory mode never touches disk", () => {
    const store = new JsonStore(null);
    registerUser(store, "mem@example.com", "password-123");
    expect(store.read().users).toHaveLength(1);
  });
});
