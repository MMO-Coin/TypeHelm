import type { ExecutionJournal } from "./journal.js";
import { executionMetrics, type ExecutionObservations } from "./metrics.js";
import { executionHealth } from "./health.js";

/** Read once. Keep storage failures distinct from an empty queue. */
export async function inspectExecutionHealth(journal: Pick<ExecutionJournal, "list">, observations: ExecutionObservations = {}) {
  let entries;
  try {
    entries = await journal.list();
  } catch {
    return { health: "unavailable", metrics: null } as const;
  }
  try {
    const metrics = executionMetrics(entries, observations);
    return { health: executionHealth(metrics), metrics } as const;
  } catch {
    return { health: "invalid", metrics: null } as const;
  }
}
export type ExecutionDiagnostics = Awaited<ReturnType<typeof inspectExecutionHealth>>;
