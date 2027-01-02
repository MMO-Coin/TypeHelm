import { createMemoryOperationStore } from "@typehelm/cli/execution";
import { transactionExample as example } from "./transaction-execution.js";

// Reuse the fake bank, but keep the branded journal IDs in the package that created them.
export async function transactionExample(version: 0 | 1 = 0) {
  const fixture = await example(version);
  const store = createMemoryOperationStore();
  return { ...fixture, store, options: { ...fixture.options, store } };
}
