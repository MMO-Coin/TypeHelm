import { AccountRole, blockhash, compileTransaction, getAddressEncoder } from "@solana/kit";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertExecutionIdentity, deriveExecutionId, executionMessageDigest } from "../../src/execution/identity.js";
import type { ExecutionIntent } from "../../src/execution/types.js";
import { compactProof, encodeBinaryMetadata, planCheckpointPublication } from "../../src/proofs.js";
import { buildTransactionMessage } from "../../src/transactions.js";
import { checkpointPair, observationOnly } from "../proof-checkpoint.js";
import { key } from "../proof-f2.js";
import { genesis, planningInput } from "../proof-planning.js";

const common = {
  operationId: "claim:7",
  genesisHash: genesis,
  beneficiary: key(3),
  feePayer: key(2),
  authorityGeneration: 0n,
  policy: {
    version: 1,
    maxPriorityFeeLamports: 250n,
    maxTotalFeeLamports: 9007199254740993n,
    maxRentLamports: 5000n,
    maxTipLamports: 0n,
    maxTransactions: 14,
    maxAttempts: 2,
  },
};
const ix = {
  programAddress: key(100),
  accounts: [
    { address: key(1), role: AccountRole.READONLY_SIGNER },
    { address: key(3), role: AccountRole.WRITABLE },
  ],
  data: Uint8Array.of(0, 255),
};
const transaction = {
  ...common,
  kind: "transaction",
  authority: key(1),
  programAddress: ix.programAddress,
  instructions: [ix, { programAddress: key(101) }] as const,
} satisfies ExecutionIntent;
const frozen = "exec:v1:39b571ba01b01b59c7356347a665b1dc5dec7aca39c06d63ae127797db0474a2";

describe("execution intent identity", () => {
  it("survives a restart, object reordering and equivalent empty instruction fields", async () => {
    const id = await deriveExecutionId(transaction);
    expect(id).toBe(frozen);
    const copy = structuredClone(transaction);
    await expect(
      assertExecutionIdentity(id, {
        instructions: [ix, { programAddress: key(101), accounts: [], data: new Uint8Array() }],
        programAddress: ix.programAddress,
        authority: copy.authority,
        kind: "transaction",
        ...common,
      }),
    ).resolves.toBeUndefined();
    const pending = deriveExecutionId(copy);
    copy.instructions[0].data![0] = 42;
    copy.policy.maxTipLamports = 8n;
    expect(await pending).toBe(id);
    expect(await deriveExecutionId(copy)).not.toBe(id);
  });

  it("separates per-attempt wire bytes from the approved intent", async () => {
    const id = await deriveExecutionId(transaction);
    const inputs = { feePayer: common.feePayer, instructions: transaction.instructions };
    const variants = [
      { ...inputs, version: 0 as const },
      { ...inputs, version: 1 as const, computeUnitLimit: 400000, loadedAccountsDataSizeLimit: 8000000 },
    ];
    const digests = new Set<string>();
    for (const request of variants)
      for (const hash of [key(8), key(9)]) {
        const tx = compileTransaction(buildTransactionMessage(request, { blockhash: blockhash(hash), lastValidBlockHeight: 700n }));
        const digest = await executionMessageDigest(tx.messageBytes);
        expect(digest).toBe(createHash("sha256").update(Uint8Array.from(tx.messageBytes)).digest("hex"));
        digests.add(digest);
        await assertExecutionIdentity(id, transaction);
      }
    expect(digests.size).toBe(4);
  });

  it("rejects reuse across identities, approval fields, ordering and privileges", async () => {
    const id = await deriveExecutionId(transaction);
    const replace = (first: typeof ix) => [first, transaction.instructions[1]];
    for (const patch of [
      { operationId: "claim:8" },
      { genesisHash: key(98) },
      { authority: key(4) },
      { beneficiary: key(4) },
      { feePayer: key(4) },
      { programAddress: key(101) },
      { authorityGeneration: undefined },
      { authorityGeneration: 1n },
      { policy: { ...common.policy, version: 2 } },
      { policy: { ...common.policy, maxTotalFeeLamports: 9007199254740992n } },
      { instructions: [...transaction.instructions].reverse() },
      { instructions: replace({ ...ix, data: Uint8Array.of(255, 0) }) },
      { instructions: replace({ ...ix, accounts: [...ix.accounts].reverse() }) },
      { instructions: replace({ ...ix, accounts: [ix.accounts[0], ix.accounts[0], ix.accounts[1]] }) },
      { instructions: replace({ ...ix, accounts: [ix.accounts[0], { ...ix.accounts[1], role: AccountRole.READONLY }] }) },
    ])
      await expect(assertExecutionIdentity(id, { ...transaction, ...patch })).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
  });

  it("rejects malformed fields, ambiguous instruction data and out-of-range counters", async () => {
    for (const patch of [
      { operationId: " " },
      { genesisHash: "no" },
      { authorityGeneration: 1n << 64n },
      { authorityGeneration: -1n },
      { policy: { ...common.policy, maxAttempts: 0 } },
      { policy: { ...common.policy, maxRentLamports: 1 } },
      { instructions: [] },
      { instructions: [{ ...ix, accounts: [{ address: key(2), role: 4 }] }] },
      { instructions: [{ ...ix, data: [1, 2] }] },
      { instructions: [{ ...ix, accounts: [{ ...ix.accounts[0], addressIndex: 0 }] }] },
      { beneficiary: "invalid" },
      { kind: "unknown" },
      { callback: () => {} },
    ])
      await expect(deriveExecutionId({ ...transaction, ...patch } as ExecutionIntent)).rejects.toMatchObject({ code: "INVALID_EXECUTION_INTENT" });
  });

  it.each(["utf8", "binary-v1"] as const)("binds canonical %s evidence, independent of F1/F2 delivery and read slot", async (profile) => {
    const base = (await planningInput(0)).claim.proof;
    const proof =
      profile === "utf8"
        ? base
        : { ...base, metadata: encodeBinaryMetadata({ version: 1, sourceId: 1n, observationSequence: 2n, observedSlot: 130n, payload: Uint8Array.of(255) }) };
    const { claim } = await planningInput(0, profile, proof);
    const intent = { ...common, kind: "claim", claim, sessionNonce: 0n } as const;
    const id = await deriveExecutionId(intent);
    const compact = compactProof(proof, claim.context, profile);
    await assertExecutionIdentity(id, { ...intent, claim: { ...claim, inputFormat: "F2", proof: compact, context: { ...claim.context, slot: 151n } } });
    const changed = await planningInput(0, profile, { ...proof, siblings: [new Uint8Array(32), ...proof.siblings.slice(1)] });
    const otherMarket = structuredClone(claim);
    otherMarket.context.expected.marketId++;
    otherMarket.context.records[0].marketId++;
    // The binary leaf already commits to the selector. P1 rejects this change
    // before an execution ID can be assigned.
    await expect(assertExecutionIdentity(id, { ...intent, claim: otherMarket })).rejects.toMatchObject({
      code: profile === "binary-v1" ? "CONTEXT_MISMATCH" : "EXECUTION_ID_MISMATCH",
    });
    for (const patch of [{ claim: changed.claim }, { sessionNonce: 1n }, { sessionNonce: undefined }, { before: [ix] }, { after: [ix] }]) {
      await expect(assertExecutionIdentity(id, { ...intent, ...patch })).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
    }
    await expect(deriveExecutionId({ ...intent, claim: { ...claim, claimed: true } })).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    await expect(deriveExecutionId({ ...intent, claim: { ...claim, inputFormat: "F2", proof: { ...compact, marketId: 1000n } } })).rejects.toMatchObject({
      code: "CONTEXT_MISMATCH",
    });
  });

  it("preserves the original two-account F1 verifier as a separate deployment", async () => {
    const { claim } = await planningInput(0);
    const original = {
      verifier: "f1",
      claimed: false,
      authority: claim.authority,
      programAddress: claim.programAddress,
      root: claim.context.expected.root,
      proof: claim.proof,
    } as const;
    const intent = { ...common, kind: "claim", claim: original } as const;
    const id = await deriveExecutionId(intent);
    await assertExecutionIdentity(id, { ...intent, claim: { ...original, inputFormat: "F1", profile: "utf8" } });
    await expect(assertExecutionIdentity(id, { ...intent, claim })).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
  });

  it("requires authenticated evidence for a shortened checkpoint witness", async () => {
    const [a] = await checkpointPair();
    const { programAddress } = a.claim;
    const pub = (await planCheckpointPublication(a, { programAddress, rentLamports: 1800000n, maxRentLamports: 1800000n })).selected!;
    const data = Buffer.alloc(120);
    createHash("sha256").update("account:SharedCheckpoint").digest().copy(data, 0, 0, 8);
    data.set(pub.request.instructions[0].data!.subarray(8, 72), 8);
    data.set(getAddressEncoder().encode(a.feePayer), 72);
    data.writeBigUInt64LE(150n, 104);
    data.writeBigUInt64LE(200n, 112);
    const checkpoint = { address: pub.cache, programAddress, executable: false, data, slot: 155n };
    const intent = { ...common, kind: "claim", claim: observationOnly(a).claim } as const;
    await expect(deriveExecutionId(intent)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    const full = await deriveExecutionId({ ...intent, claim: a.claim });
    await assertExecutionIdentity(full, { ...intent, claim: a.claim, checkpoint });
    const compact = compactProof(a.claim.proof, a.claim.context, a.claim.profile);
    await assertExecutionIdentity(full, {
      ...intent,
      checkpoint,
      claim: { ...intent.claim, inputFormat: "F2", proof: { ...compact, siblings: compact.siblings.slice(0, 9) } },
    });
    const pending = deriveExecutionId({ ...intent, checkpoint });
    data[8] ^= 1;
    expect(await pending).toBe(full);
    await expect(deriveExecutionId({ ...intent, checkpoint })).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
  });
});
