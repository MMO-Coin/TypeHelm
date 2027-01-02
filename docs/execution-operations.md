# Inspect execution health

## Read a journal

Use a journal for the scope you want to inspect. An operation journal covers one business action. A SQLite journal can cover many execution IDs.

```ts
import { inspectExecutionHealth, type ExecutionJournal, type ExecutionObservations } from "@typehelm/cli/execution";

export async function observe(journal: ExecutionJournal, window: ExecutionObservations) {
  const report = await inspectExecutionHealth(journal, window);
  return JSON.stringify(report);
}
```

The reader calls `list()` once. It never calls a wallet, prunes a row or schedules a retry. It returns counts and decimal lamport strings. It omits signatures, addresses, packets, URLs and exception messages. Use `redactExecutionState` for a single status, version and attempt. It returns null for unrecognized input.

## Interpret the result

| Health | Operator action |
| --- | --- |
| unavailable | Restore access to the original store. Keep pending work paused. |
| invalid | Check the diagnostic inputs and journal validation. |
| disputed | Compare providers, effects and historical coverage before settlement. |
| attention | Inspect unknown outcomes, incomplete history, contention, expiry or a missing rent debit. |
| pending | Let the original coordinator reconcile sent transactions. |
| clear | The observed scope has no outstanding work or reported conflicts. |

A clear result grants no permission to sign or send. Pending includes preflight, unknown, disputed and confirmed rows until they reach a terminal state. The journal may retain expired rows after work stops. A complete archive can still lack verified application effects. The report counts those unresolved observations separately.

## Supply an observation window

Pass one `retry`, `contention` or `rpc-disagreement` event for each occurrence. Pass historical reports in `evidence`. Disputes take precedence over complete coverage. The SDK has no global counters. Keep the same window and scope when comparing snapshots.

Supply each verified fee and rent movement once in `settled`. Fee totals include base fees, priority fees and tips. Rent outstanding is rent paid less refunds. A refund larger than the recorded deposits produces null. A zero sample count means the caller supplied no accounting evidence. A journal quote alone never counts as spending.

For a failed send or a missing receipt, follow the [failure matrix](execution-failure-matrix.md).
