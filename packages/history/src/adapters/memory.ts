import { checkRequest, compareSlots, copySlots, type CoverageSlots, type CoverageStore } from "../persistence.js";

/** Process-local storage for tests and temporary observers. */
export function createMemoryCoverageStore(): CoverageStore {
  const partitions = new Map<number, CoverageSlots>();
  return {
    load(partitionId, maxBytes) {
      checkRequest(partitionId, maxBytes);
      return copySlots(partitions.get(partitionId) ?? [null, null], maxBytes);
    },
    commit(change) {
      const { partitionId, maxBytes, slot, bytes } = change;
      checkRequest(partitionId, maxBytes);
      const current = partitions.get(partitionId) ?? [null, null];
      const result = compareSlots(current, change);
      if (result !== "write") return result;
      const next = new Uint8Array(bytes);
      partitions.set(partitionId, slot === 0 ? [next, current[1]] : [current[0], next]);
      return "committed";
    },
  };
}
