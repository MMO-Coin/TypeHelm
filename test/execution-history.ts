import { getSignatureFromTransaction, type Instruction, type Signature } from "@solana/kit";
import { vi } from "vitest";
import { createCoverage, getCoverageSummary, markRetrieved, applyVerificationResult } from "../packages/history/src/coverage.js";
import { createHistoricalRpcReader } from "../packages/history/src/rpc.js";
import { verifyHistoricalRecord } from "../packages/history/src/verify.js";
import { validateManifest, resolveExpectedCoverage } from "../packages/history/src/manifest.js";
import { createVerificationPolicy } from "../packages/history/src/policy.js";
import { createExecutionEvidence } from "../src/execution/evidence/adapter.js";
import type { EffectQuery, EvidencePolicy, EvidenceReaders, ObservedEffects, RecordEvidence } from "../src/execution/evidence/types.js";
import { createTransactionCoordinator } from "../src/execution/transaction-coordinator.js";
import { decodeTransaction } from "../src/transactions/decode.js";
import type { SessionHistoryRecord, SessionHistoryRpc } from "../src/proofs/session-history.js";
import { reply } from "./execution-retry.js";
import { key } from "./proof-f2.js";
import { transactionExample } from "./transaction-execution.js";

export const blockHash = key(71);
export const slot = 109n;
const manifestRef = "local-109";

export async function historyExample(version: 0 | 1 = 0, fixture = transactionExample(version), batch?: readonly Instruction[]) {
  const f = await fixture;
  f.control.level = "finalized";
  const options = { ...f.options, authorityGeneration: 7n, request: { ...f.options.request, instructions: batch ?? f.instructions } };
  const { genesisHash, programAddress: programId, beneficiary } = options.operation;
  const changes = [{ address: batch?.[0].accounts?.[1].address ?? beneficiary, before: 10n, after: 14n }];
  const policy: EvidencePolicy = { manifestRef, changes };
  const staging: string[] = [];
  const packets = () => [...staging, ...f.methods.sendTransaction.mock.calls.map(([wire]) => wire)];
  const signatures = () => packets().map((wire) => getSignatureFromTransaction(decodeTransaction(wire)));
  const block = vi.fn(() => reply({ blockhash: blockHash, signatures: signatures() }));
  const rpc = {
    getGenesisHash: f.methods.getGenesisHash,
    getBlock: block,
    getTransaction: (signature: Signature) => {
      const i = signatures().indexOf(signature);
      if (i >= 0 && i < staging.length) return reply({ slot, version, transaction: [staging[i], "base64"], meta: { err: null } });
      return f.methods.getTransaction();
    },
  } as unknown as SessionHistoryRpc;
  const source = { independent: true, sameGroup: false, conflict: false, failed: false };
  const verifyRecord = vi.fn(async (record: SessionHistoryRecord, signal: AbortSignal): Promise<RecordEvidence | null> => {
    const scope = {
      genesisHash,
      programId,
      commitment: "finalized" as const,
      startSlot: slot,
      endSlotExclusive: slot + 1n,
      filterVersion: 1,
      orderingVersion: 1,
    };
    const parentSlot = slot - 1n,
      previousBlockhash = key(70);
    const wires = packets();
    // An isolated manifest for the signed fixtures. Derive identities from the ledger, never the candidate record.
    const records = wires.map((wire, transactionIndex) => {
      const tx = decodeTransaction(wire);
      const index = tx.instructions.findIndex((i) => i.programAddress === programId);
      return {
        schemaVersion: 1,
        transactionBytes: Uint8Array.from(Buffer.from(wire, "base64")),
        identity: {
          genesisHash,
          programId,
          identityVersion: 1,
          slot,
          blockHash,
          transactionIndex,
          instructionPath: record.identity.instructionPath.length ? [index] : [],
          transactionId: { transactionVersion: version, scheme: "ed25519", bytes: Uint8Array.from(tx.signatures[tx.feePayer]!) },
        },
      };
    });
    const expectedRecords = BigInt(records.length);
    const manifest = validateManifest({
      schemaVersion: 1,
      manifestRef,
      scope,
      expectedRecords,
      ranges: [
        {
          status: "available",
          startSlot: slot,
          endSlotExclusive: slot + 1n,
          evidenceRef: "test-block",
          blocks: [{ slot, blockHash, parentSlot, previousBlockhash, expectedRecords, identities: records.map((r) => r.identity) }],
        },
      ],
    });
    const readers = ["east", "west"].map((sourceId, i) =>
      createHistoricalRpcReader(
        {
          getGenesisHash: () => reply(genesisHash),
          getSlot: () => reply(slot),
          getBlock: () =>
            reply({
              blockhash: blockHash,
              previousBlockhash,
              parentSlot,
              transactions: wires.map((wire, index) => ({
                transaction: [wire, "base64"],
                version,
                meta: { err: (source.failed || (source.conflict && i === 1)) && index === wires.length - 1 ? "InvalidArgument" : null },
              })),
            }),
        },
        { expectedGenesisHash: genesisHash, sourceId },
      ),
    );
    const trustedReaders = new Map(readers.map((reader, i) => [reader, source.sameGroup ? "same" : "group-" + i]));
    const coverage = createCoverage(
      resolveExpectedCoverage(manifest, (m) => m === manifest),
      { trustedReaders, policy: createVerificationPolicy(scope, { requireIndependentEvidence: source.independent }) },
    );
    const observations = await Promise.all(readers.map((r) => r.readSlot(slot, { abortSignal: signal })));
    async function apply(item: (typeof records)[number] | SessionHistoryRecord) {
      const claim = await markRetrieved(coverage, item);
      const verification = await verifyHistoricalRecord(item, coverage.policy, { observations, position: { coverage: coverage.expected, claim } });
      const position = applyVerificationResult(coverage, claim, verification);
      return { verification, position };
    }
    for (const item of records) await apply(item);
    const checked = await apply(record);
    return { ...checked, summary: getCoverageSummary(coverage) };
  });
  const effects = (query: EffectQuery): ObservedEffects => ({ ...query, authority: options.authority, authorityGeneration: 7n, beneficiary, changes });
  const readEffects = vi.fn(async (query: EffectQuery, _signal: AbortSignal): Promise<readonly ObservedEffects[]> => [effects(query)]);
  const readers = { rpc, verifyRecord, readEffects } satisfies EvidenceReaders;
  const create = (p = policy) => createExecutionEvidence(options, p, readers);
  const execute = async (p = policy) => {
    const history = await create(p);
    const c = await createTransactionCoordinator({ ...options, verifyEffects: history.verifyEffects });
    await c.execute(f.approve);
    return { c, history };
  };
  return { ...f, options, staging, signatures, source, block, verifyRecord, readEffects, readers, policy, create, execute, effects };
}
