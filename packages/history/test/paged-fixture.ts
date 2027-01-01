import { createMemoryCoverageStore, type CoverageSlots, type CoverageWrite, type ReclaimableStore } from "../src/recoveryApi.js";
import { cursorFixture, cursorOptions, signaturePolicy } from "./cursor-fixture.js";

export function pagedFixture(count = 9) {
  const { expected, records } = cursorFixture(count);
  const objects = new Map<string, Uint8Array>();
  const memory = createMemoryCoverageStore();
  const slots = new Map<number, CoverageSlots>();
  const writes: string[] = [];
  let epoch = 0;
  let failSweep = false;
  const store: ReclaimableStore = {
    load(id, cap) {
      return slots.get(id) ?? memory.load(id, cap);
    },
    async commit(change: CoverageWrite) {
      const result = await memory.commit(change);
      slots.set(change.partitionId, await memory.load(change.partitionId, change.maxBytes));
      return result;
    },
    read: (key) => objects.get(key) ?? null,
    write(key, bytes) {
      objects.set(key, bytes.slice());
      writes.push(key);
    },
    maintenanceEpoch: () => String(epoch),
    async collect(mark) {
      epoch++;
      const keep = new Set<string>();
      await mark((key) => {
        keep.add(key);
      });
      let removed = 0;
      for (const key of objects.keys())
        if (!keep.has(key)) {
          objects.delete(key);
          removed++;
          if (failSweep) throw Error("sweep interrupted");
        }
      return removed;
    },
  };
  const options = { ...cursorOptions, store, policy: signaturePolicy, paged: { store, limits: { maxPhysicalPageBytes: 520, maxActivePages: 1 } } };
  return {
    expected,
    records,
    options,
    objects,
    store,
    slots,
    writes,
    interrupt(value: boolean) {
      failSweep = value;
    },
  };
}
