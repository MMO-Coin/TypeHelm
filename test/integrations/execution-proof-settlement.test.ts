import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { blockhash, compileTransaction, getBase64EncodedWireTransaction, signTransaction, getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { historyExample, blockHash, slot } from "../execution-history.js";
import { transactionExample } from "../transaction-execution.js";
import { checkpointPair } from "../proof-checkpoint.js";
import { proofInstructions } from "../../src/proofs/claims.js";
import { key, reference } from "../proof-f2.js";
import { planningInput } from "../proof-planning.js";
import { decodeCompleteProof } from "../../src/proofs/encoding.js";
import { buildTransactionMessage } from "../../src/transactions/message.js";
import { planProofExecution, planIncrementalProofExecution, planCheckpointPublication, planCheckpointClaim } from "../../src/proofs/planner.js";
import { CHECKPOINT_SPACE } from "../../src/proofs/checkpoint.js";
import { createEconomicEvidence, createEconomicVerifier, type EconomicPlan } from "../../src/execution.js";

async function example(format: "F1" | "F2" | "checkpoint", wrongNonce = false) {
  const fixture = await transactionExample(1);
  const [input] = await checkpointPair("utf8", fixture.payer.address);
  const { claim } = input;
  const direct = await proofInstructions(claim);
  const context = { ...claim.context, slot };
  const program = claim.programAddress;
  const operation = {
    ...fixture.options.operation,
    action: "proof-claim",
    scope: getAddressDecoder().decode(context.records[0].market),
    subject: direct.record,
    beneficiary: claim.authority,
    nonce: context.expected.checkpointSequence + (wrongNonce ? 1n : 0n),
  };
  const route = format === "checkpoint" ? ("checkpoint" as const) : ("direct" as const);
  async function cache() {
    const pub = (await planCheckpointPublication(input, { programAddress: program, rentLamports: 1800000n, maxRentLamports: 1800000n })).selected!;
    const data = Buffer.alloc(CHECKPOINT_SPACE);
    createHash("sha256").update("account:SharedCheckpoint").digest().copy(data, 0, 0, 8);
    data.set(pub.request.instructions[0].data!.subarray(8, 72), 8);
    data.set(getAddressEncoder().encode(input.feePayer), 72);
    data.writeBigUInt64LE(slot - 1n, 104);
    data.writeBigUInt64LE(200n, 112);
    return { address: pub.cache, programAddress: program, executable: false, data, slot };
  }
  const checkpoint = format === "checkpoint" ? await cache() : undefined;
  const instructions = checkpoint
    ? (await planCheckpointClaim({ ...input, claim: { ...claim, context }, version: 1 }, checkpoint)).selected!.request.instructions
    : [direct.instructions[format === "F1" ? "F1" : "F2"]!];
  const f = await historyExample(1, Promise.resolve({ ...fixture, options: { ...fixture.options, operation } }), instructions);
  const field = { address: operation.subject, program, field: "claimed", before: 0n, after: 1n };
  const economic: EconomicPlan = { operation, feeLamports: 5000n, balances: [], fields: [field] };
  const policy = { ...f.policy, economic, changes: [{ address: field.address, before: 0n, after: 1n }] };
  const { c } = await f.execute(policy);
  expect(c.status).toBe("pending");
  const archive = { signature: c.entry.state.signature!, instructionIndex: 0, genesisHash: operation.genesisHash, context, profile: claim.profile, checkpoint };
  f.readEffects.mockImplementation(async (q) => [{ ...f.effects(q), changes: policy.changes }]);
  const history = await createEconomicEvidence(f.options, { ...policy, proof: { route, instructionIndex: 0, archive } }, f.readers);
  const observe = (before: bigint, after: bigint) =>
    f.readEffects.mockImplementation(async (q) => [
      { ...f.effects(q), changes: policy.changes, economic: { ...q, operation, balances: [], fields: [{ ...field, before, after }] } },
    ]);
  return { history, observe, economic, f };
}
it.each(["F1", "F2", "checkpoint"] as const)("requires both authenticated %s membership and one fresh claim transition", async (format) => {
  const { history, observe, economic } = await example(format);
  expect(() => createEconomicVerifier(economic, async () => null)).toThrow(/createEconomicEvidence/);
  expect(await history.inspect()).toMatchObject({ status: "unresolved", coverage: "incomplete" });
  observe(0n, 1n);
  expect(await history.inspect()).toMatchObject({ status: "verified", level: "E5" });
  observe(1n, 1n);
  expect((await history.inspect()).status).toBe("disputed");
  observe(0n, 0n);
  expect((await history.inspect()).status).toBe("disputed");
});
it("does not settle a valid proof against a different checkpoint nonce", async () => {
  const { history, observe, f } = await example("F2", true);
  observe(0n, 1n);
  expect((await history.inspect()).status).toBe("disputed");
  expect(f.readEffects).not.toHaveBeenCalled();
});

it.each(["temporary", "incremental"] as const)("requires all %s segments and the final economic transition", async (route) => {
  const fixture = await transactionExample(1);
  const { payer } = fixture;
  const input = await planningInput(0, "utf8", decodeCompleteProof(reference(64, 4096).complete), payer.address);
  const { claim } = input;
  const program = claim.programAddress;
  const context = { ...claim.context, slot };
  const limits = { programAddress: program, nonce: 27n, expiresAtSlot: 195n, rentLamports: 50000000n, maxRentLamports: 50000000n, maxTransactions: 32 };
  const request = { ...input, version: 1 as const, mode: "fixed" as const };
  const result =
    route === "temporary" ? await planProofExecution(request, limits) : await planIncrementalProofExecution(request, { ...limits, maxSiblingsPerStep: 8 });
  if (result.status !== "temporary" && result.status !== "incremental") throw Error("No staged proof");
  const plan = result.status === "temporary" ? result.temporary : result.selected;
  const subject = plan.finish.request.instructions[0].accounts![1].address;
  const operation = {
    ...fixture.options.operation,
    action: "proof-claim",
    scope: getAddressDecoder().decode(context.records[0].market),
    subject,
    beneficiary: payer.address,
    nonce: context.expected.checkpointSequence,
  };
  const f = await historyExample(1, Promise.resolve({ ...fixture, options: { ...fixture.options, operation } }), plan.finish.request.instructions);
  for (const step of [plan.open, ...plan.writes, ...("advances" in plan ? plan.advances : [])]) {
    const message = buildTransactionMessage(step.request, { blockhash: blockhash(key(15)), lastValidBlockHeight: 700n });
    f.staging.push(getBase64EncodedWireTransaction(await signTransaction([payer.keyPair], compileTransaction(message))));
  }
  const fields = [{ address: subject, program, field: "claimed", before: 0n, after: 1n }];
  const economic = { operation, feeLamports: 5000n, balances: [], fields };
  const policy = { ...f.policy, economic, changes: [{ address: subject, before: 0n, after: 1n }] };
  expect((await f.execute(policy)).c.status).toBe("pending");
  const positions = f.signatures().map((signature, transactionIndex) => ({ signature, slot, blockHash, transactionIndex, instructionIndex: 0 }));
  const archives = positions.map(({ signature }) => ({ signature, instructionIndex: 0, genesisHash: operation.genesisHash, context, profile: claim.profile }));
  const anchor = {
    route,
    expectedGenesisHash: operation.genesisHash,
    programAddress: program,
    authority: payer.address,
    funder: payer.address,
    nonce: plan.nonce,
    profile: claim.profile,
    commitment: "digest" in plan ? plan.digest : plan.session,
    session: "buffer" in plan ? plan.buffer : plan.progress,
  };
  const proof = { route, anchor, archives, positions, instructionIndex: 0 };
  f.readEffects.mockImplementation(async (q) => [{ ...f.effects(q), changes: policy.changes, economic: { ...q, operation, balances: [], fields } }]);
  expect(await (await f.create({ ...policy, proof })).inspect()).toMatchObject({ status: "verified", level: "E5" });
  const missing = archives.map((a, i) => (i === 0 ? { ...a, context: { ...a.context, records: [] } } : a));
  expect(await (await f.create({ ...policy, proof: { ...proof, archives: missing } })).inspect()).toMatchObject({ status: "unresolved" });
});
