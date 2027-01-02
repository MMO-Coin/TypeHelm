/** Exercise the real journal codec and drivers with synthetic observations only. */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { blockhash, getAddressDecoder, getBase58Decoder, signature } from "@solana/kit";
import { IDBFactory } from "fake-indexeddb";
import { deriveExecutionId } from "../dist/execution/identity.js";
import { createExecutionJournal, liveApproval, type ExecutionJournal, type RestartAction } from "../dist/execution/journal.js";
import { createMemoryStorage } from "../dist/execution/memory.js";
import { openIndexedDbJournal } from "../dist/execution/indexeddb.js";
import type { ExecutionEvent, ExecutionIntent, ExecutionStatus } from "../dist/execution/types.js";

const expected: Record<ExecutionStatus, RestartAction> = {
  created: "fresh-approval",
  planned: "fresh-approval",
  prepared: "fresh-approval",
  "awaiting-signatures": "fresh-approval",
  signed: "fresh-approval",
  submitting: "reconcile",
  submitted: "reconcile",
  unknown: "reconcile",
  reconciling: "reconcile",
  disputed: "disputed",
  confirmed: "verify-receipt",
  finalized: "verify-receipt",
  failed: "verify-receipt",
  blocked: "stopped",
  cancelled: "stopped",
  expired: "stopped",
};
const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const preparation = { blockhash: blockhash(key(7)), messageDigest: "a7".repeat(32), verificationSlot: 100n, lastValidBlockHeight: 500n };

export function latency(samples: readonly number[]) {
  assert(samples.length && samples.every((x) => Number.isFinite(x) && x >= 0));
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  return { samples: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

export async function measure(writer: ExecutionJournal, reader: ExecutionJournal, rounds: number) {
  const reads: number[] = [],
    writes: number[] = [];
  const boundaries = new Set<string>();
  async function time<T>(times: number[], work: () => Promise<T>) {
    const start = performance.now();
    const value = await work();
    times.push(performance.now() - start);
    return value;
  }
  for (const version of [0, 1] as const)
    for (let i = 0; i < rounds; i++) {
      const sig = signature(getBase58Decoder().decode(new Uint8Array(64).fill(1 + (i % 250))));
      const receipt = { version, signature: sig, slot: 101n, commitment: "confirmed", outcome: "succeeded" } as const;
      const prepared = [{ status: "planned" }, { status: "prepared", preparation }] as const;
      const delivery = [
        ...prepared,
        { status: "awaiting-signatures" },
        { status: "signed", signature: sig, messageDigest: preparation.messageDigest },
        { status: "submitting" },
      ] as const;
      const paths = [
        [...delivery, { status: "submitted" }, { status: "confirmed", receipt }, { status: "finalized", receipt: { ...receipt, commitment: "finalized" } }],
        [
          ...delivery,
          { status: "unknown" },
          { status: "disputed" },
          { status: "reconciling" },
          { status: "failed", receipt: { ...receipt, outcome: "failed" } },
        ],
        [...prepared, { status: "expired", blockHeight: 501n }],
        [{ status: "blocked" }],
        [{ status: "cancelled" }],
      ] as const;
      for (const [index, path] of paths.entries()) {
        const intent: Extract<ExecutionIntent, { kind: "transaction" }> = {
          kind: "transaction",
          operationId: ["recovery", version, i, index].join(":"),
          genesisHash: key(99),
          programAddress: key(100),
          instructions: [{ programAddress: key(100), data: Uint8Array.of(7) }],
          feePayer: key(1),
          authority: key(1),
          beneficiary: key(2),
          policy: {
            version: 1,
            maxPriorityFeeLamports: 0n,
            maxTotalFeeLamports: 10000n,
            maxRentLamports: 0n,
            maxTipLamports: 0n,
            maxAttempts: 2,
            maxTransactions: 1,
          },
        };
        const executionId = await deriveExecutionId(intent);
        const attempt = { executionId, version, step: "direct", stepIndex: 0, attempt: 0 } as const;
        const handle = await time(writes, () => writer.begin(intent, attempt));
        async function restore() {
          const recovered = await time(reads, () =>
            reader.recover(executionId, { genesisHash: intent.genesisHash, programAddress: intent.programAddress, sessionAddress: null }),
          );
          assert(recovered);
          assert.deepEqual(recovered.entry, handle.entry);
          const { status } = handle.entry.state;
          assert.equal(recovered.action, expected[status]);
          assert.throws(() => liveApproval(recovered), { code: "RECOVERY_REQUIRED" });
          boundaries.add("v" + version + "/" + status);
        }
        await restore();
        for (const event of path) {
          const update: ExecutionEvent = { ...attempt, revision: handle.entry.state.revision, ...event };
          await time(writes, () => handle.append(update));
          await restore();
        }
      }
    }
  assert.equal(boundaries.size, 2 * Object.keys(expected).length);
  return { boundaries: [...boundaries].sort(), readMs: latency(reads), writeMs: latency(writes) };
}

export async function benchmarkRecovery(rounds = 20) {
  assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 1000);
  const memory = createMemoryStorage(),
    factory = new IDBFactory();
  const open = () => openIndexedDbJournal("execution-benchmark", factory);
  async function run(writer: ExecutionJournal, reader: ExecutionJournal) {
    try {
      return await measure(writer, reader, rounds);
    } finally {
      writer.close();
      reader.close();
    }
  }
  return { rounds, memory: await run(createExecutionJournal(memory), createExecutionJournal(memory)), fakeIndexedDB: await run(await open(), await open()) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert(process.argv.length === 2);
  console.log(JSON.stringify(await benchmarkRecovery()));
}
