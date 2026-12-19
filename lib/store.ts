import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { StoreData } from "./types";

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
        orders: parsed.orders ?? [],
      };
    }
    return { users: [], sessions: [], orders: [] };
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
