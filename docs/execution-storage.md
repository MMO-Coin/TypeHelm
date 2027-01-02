# Execution journal storage

Use a separate journal for each application and trust boundary. The [coordinator](execution-architecture.md) records a step before handing it to the wallet and records a possible send before handing the signed packet to a transport. Keep the original operation inputs and execution ID in application storage so that you can [resume](execution-recovery.md) after a restart.

## Open a browser journal

Install the optional `@noble/hashes` peer before importing the execution SDK. Open the journal once per application session. Close it when the application no longer needs the connection.

```ts
import { openIndexedDbJournal, exportExecutionEvidence } from "@typehelm/cli/execution";

export async function readLocalHistory() {
  const journal = await openIndexedDbJournal("my-app-production");
  try {
    const entries = await journal.list();
    return exportExecutionEvidence(entries, "jsonl");
  } finally {
    journal.close();
  }
}
```

The browser adapter requests strict durability and waits for transaction completion. A blocked open, quota abort or unavailable database stops execution. Surface the error and restore access before continuing. A new in-memory journal cannot tell you whether an earlier send landed.

## Choose a driver

- `createMemoryJournal()` keeps entries for the life of one process. Use it for tests. Two handles over the same `createMemoryStorage()` can share rows in one process.
- `openIndexedDbJournal(name, factory?)` opens the browser database on demand. Importing the module in Node does not open a database.
- `createExecutionJournal(storage)` takes a `JournalStorage` implementation. Implement `read`, `all`, `compareAndSwap` and `close`. Compare the complete previous string and replace it in one atomic transaction. Null means absent. Resolve only after commit. A stale writer must get false. Keep RPC and wallet calls outside that transaction.

A row contains the execution ID, scope, revision, step transitions, approval digest, signature when available, fees, session address and previous receipts. It excludes wallet keys, endpoints, signed packets and raw witness bytes. The checksum detects corruption. Anyone with write access can replace a row and its checksum. Recheck history and program state before trusting outcomes.

## Retention and evidence

Call `journal.prune()` explicitly. The defaults keep finalized entries for 30 days and other eligible terminal entries for seven days, with up to 1,000 eligible rows. Pending, disputed and merely confirmed attempts survive pruning. Session records stay protected until a finalized finish or cancellation, apart from a cancellation before opening. Export evidence before pruning if you need longer retention.

CSV and JSONL exports contain linkable identifiers, signatures, public addresses and reported progress. Treat them as sensitive. `importExecutionEvidence` returns unverified lookup hints. It never restores approval, writes to a journal or proves inclusion. See [session reconstruction](execution-recovery.md#historical-reconstruction).
