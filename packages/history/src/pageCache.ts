/** A loading page occupies a slot. Concurrent reads of one ordinal share the same validation. */
export class PageCache<T, Key = number> {
  readonly #entries = new Map<Key, { value: Promise<T>; ready: boolean }>();
  readonly #capacity: number;
  #available: Promise<void> | undefined;
  #wake: (() => void) | undefined;

  constructor(capacity: number) {
    this.#capacity = capacity;
  }

  stats() {
    let loading = 0;
    for (const entry of this.#entries.values()) if (!entry.ready) loading++;
    return Object.freeze({ activePages: this.#entries.size, loadingPages: loading });
  }

  async get(ordinal: Key, load: () => Promise<T>): Promise<T> {
    const entries = this.#entries;
    for (;;) {
      const hit = entries.get(ordinal);
      if (hit) {
        entries.delete(ordinal);
        entries.set(ordinal, hit);
        return hit.value;
      }
      if (entries.size < this.#capacity) break;
      for (const [key, entry] of entries) {
        if (!entry.ready) continue;
        entries.delete(key);
        break;
      }
      if (entries.size < this.#capacity) break;
      // Wait for a slot without propagating errors from an unrelated lookup.
      this.#available ??= new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
      await this.#available;
    }
    const entry = { value: Promise.resolve().then(load), ready: false };
    entries.set(ordinal, entry);
    try {
      const value = await entry.value;
      entry.ready = true;
      return value;
    } catch (error) {
      entries.delete(ordinal);
      throw error;
    } finally {
      this.#wake?.();
      this.#wake = undefined;
      this.#available = undefined;
    }
  }
}
