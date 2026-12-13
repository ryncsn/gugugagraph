/**
 * Bounded Non-Resident Shadow XArray (`struct xarray` / `mapping->i_pages` equivalent).
 *
 * Pure, policy-agnostic Layer 1 structure storing evicted page shadow entries with FIFO
 * capacity bounding (mirroring Linux shadow shrinker pruning under memory pressure).
 */

export class ShadowXArray<TEntry> {
  private entries = new Map<number, TEntry>();
  private maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.entries.size;
  }

  reset(maxEntries: number): void {
    this.entries.clear();
    this.maxEntries = Math.max(1, maxEntries);
  }

  /** `xa_store()` — store a shadow entry at `pageId`, pruning the oldest entry if over bound. */
  store(pageId: number, entry: TEntry): void {
    if (this.entries.has(pageId)) {
      this.entries.delete(pageId);
    }
    this.entries.set(pageId, entry);
    if (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
  }

  /** `xa_erase()` + lookup — atomically retrieve and remove a shadow entry on refault. */
  take(pageId: number): TEntry | undefined {
    const entry = this.entries.get(pageId);
    if (entry !== undefined) {
      this.entries.delete(pageId);
    }
    return entry;
  }
}
