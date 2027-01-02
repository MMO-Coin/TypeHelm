import { expect, it } from "vitest";
import { blockhash, compileTransaction, getBase64EncodedWireTransaction, signTransaction } from "@solana/kit";
import { historyExample, blockHash, slot } from "../execution-history.js";
import { transactionExample } from "../transaction-execution.js";
import { checkpointPair } from "../proof-checkpoint.js";
import { key, reference } from "../proof-f2.js";
import { planningInput } from "../proof-planning.js";
import { proofInstructions } from "../../src/proofs/claims.js";
import { decodeCompleteProof } from "../../src/proofs/encoding.js";
import { planProofExecution } from "../../src/proofs/planner.js";
import { buildTransactionMessage } from "../../src/transactions/message.js";
import type { ProofEvidence } from "../../src/execution/evidence/types.js";
import { exportExecutionEvidence, importExecutionEvidence } from "../../src/execution/export.js";
import { createMemoryOperationStore } from "../../src/execution/operation-store.js";
import { createExecutionEvidence } from "../../src/execution/evidence/adapter.js";
import { resumeTransactionExecution } from "../../src/execution/transaction-coordinator.js";

it.each([0, 1] as const)("verifies a v%i packet and rechecks independent historical effects on restart", async (version) => {
  const f = await historyExample(version);
  const { c, history } = await f.execute();
  expect((await f.verifyRecord.mock.results[0]?.value)?.summary?.complete).toBe(true);
  expect(c.status).toBe("completed");
  const raw = await f.store.read(c.operationId);
  const report = await history.inspect();
  expect(report).toEqual({ level: "E5", status: "verified", coverage: "complete", operationId: c.operationId });
  expect(await f.store.read(c.operationId)).toBe(raw);
  f.control.hide = true;
  expect(await history.inspect()).toMatchObject({ status: "unresolved", level: "E1" });
  f.control.hide = false;
  const resumed = await resumeTransactionExecution({ ...f.options, verifyEffects: history.verifyEffects }, c.executionId);
  expect(resumed.status).toBe("completed");
  expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
  expect(f.approve).toHaveBeenCalledOnce();
});
it("keeps imported CSV hints at E0 without an operation journal", async () => {
  const f = await historyExample();
  const { c } = await f.execute();
  const { hints } = importExecutionEvidence(exportExecutionEvidence([c.entry], "csv"), "csv");
  expect(hints[0].reportedStatus).toBe("finalized");
  const observer = await createExecutionEvidence({ ...f.options, store: createMemoryOperationStore() }, { ...f.policy, ...hints[0] }, f.readers);
  expect(await observer.inspect()).toMatchObject({ level: "E0", status: "unresolved" });
});
it("does not count the same historical effect twice", async () => {
  const f = await historyExample();
  f.readEffects.mockImplementation(async (q) => [f.effects(q), f.effects(q)]);
  const { c, history } = await f.execute();
  expect(c.status).toBe("completed");
  expect(await history.inspect()).toEqual(await history.inspect());
  expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
});
it("requires independent groups by default even when the host uses a weaker history policy", async () => {
  const f = await historyExample();
  f.source.independent = false;
  f.source.sameGroup = true;
  const { c, history } = await f.execute();
  expect(c.status).toBe("pending");
  expect(await history.inspect()).toMatchObject({ level: "E4", status: "unresolved" });
  expect(await (await f.create({ ...f.policy, minimum: "E4" })).inspect()).toMatchObject({ level: "E4", status: "verified" });
});
it("never counts a failed transaction as a successful claim", async () => {
  const f = await historyExample();
  f.source.failed = true;
  f.control.err = "InvalidArgument";
  const { c, history } = await f.execute();
  expect(c.status).toBe("failed");
  expect(await history.inspect()).toMatchObject({ level: "E3", status: "failed" });
  expect(f.readEffects).not.toHaveBeenCalled();
});

it.each(["F1", "F2"] as const)("reconstructs %s using the exact instruction archive and rejects a changed root", async (format) => {
  const fixture = transactionExample(1);
  const { payer } = await fixture;
  const [{ claim }] = await checkpointPair("utf8", payer.address);
  const direct = await proofInstructions(claim);
  const f = await historyExample(1, fixture, [direct.instructions[format]!]);
  const { c } = await f.execute({ ...f.policy, proof: { route: "direct", instructionIndex: 0 } });
  expect(c.status).toBe("pending");
  expect(await (await f.create()).inspect()).toMatchObject({ status: "unresolved" });
  const context = { ...claim.context, slot };
  const archive = { signature: c.entry.state.signature!, instructionIndex: 0, genesisHash: f.options.operation.genesisHash, context, profile: claim.profile };
  const proof = { route: "direct" as const, instructionIndex: 0, archive };
  const good = await f.create({ ...f.policy, proof });
  expect(await good.inspect()).toMatchObject({ status: "verified", level: "E5" });
  const wrong = { ...context, expected: { ...context.expected, root: new Uint8Array(32) } };
  const bad = await f.create({ ...f.policy, proof: { ...proof, archive: { ...archive, context: wrong } } });
  expect(await bad.inspect()).toMatchObject({ status: "disputed" });
  expect(f.readEffects).toHaveBeenCalledOnce();
});

it("requires every signed upload segment before accepting a temporary finish", async () => {
  const fixture = transactionExample(1);
  const { payer } = await fixture;
  const input = await planningInput(0, "utf8", decodeCompleteProof(reference(64, 4096).complete), payer.address);
  const { claim } = input;
  const result = await planProofExecution(
    { ...input, version: 1, mode: "fixed" },
    {
      programAddress: claim.programAddress,
      nonce: 27n,
      expiresAtSlot: 195n,
      rentLamports: 50000000n,
      maxRentLamports: 50000000n,
      maxTransactions: 20,
    },
  );
  if (result.status !== "temporary") throw Error("Expected temporary upload");
  const plan = result.temporary;
  const f = await historyExample(1, fixture, plan.finish.request.instructions);
  for (const step of [plan.open, ...plan.writes]) {
    const message = buildTransactionMessage(step.request, { blockhash: blockhash(key(15)), lastValidBlockHeight: 700n });
    f.staging.push(getBase64EncodedWireTransaction(await signTransaction([payer.keyPair], compileTransaction(message))));
  }
  const { c } = await f.execute({ ...f.policy, proof: { route: "direct", instructionIndex: 0 } });
  expect(c.status).toBe("disputed");
  const positions = f.signatures().map((signature, transactionIndex) => ({ signature, slot, blockHash, transactionIndex, instructionIndex: 0 }));
  const archives = positions.map(({ signature, instructionIndex }) => ({
    signature,
    instructionIndex,
    genesisHash: input.expectedGenesisHash,
    context: { ...claim.context, slot },
    profile: claim.profile,
  }));
  const proof: ProofEvidence = {
    route: "temporary",
    instructionIndex: 0,
    positions,
    archives,
    anchor: {
      route: "temporary",
      expectedGenesisHash: input.expectedGenesisHash,
      programAddress: claim.programAddress,
      authority: payer.address,
      funder: payer.address,
      nonce: plan.nonce,
      commitment: plan.digest,
      session: plan.buffer,
      profile: claim.profile,
    },
  };
  const gap = await f.create({
    ...f.policy,
    proof: { ...proof, positions: positions.filter((_, i) => i !== 1), archives: archives.filter((_, i) => i !== 1) },
  });
  expect(await gap.inspect()).toMatchObject({ status: "unresolved", coverage: "incomplete" });
  expect(f.readEffects).not.toHaveBeenCalled();
  expect(await (await f.create({ ...f.policy, proof })).inspect()).toMatchObject({ status: "verified", level: "E5" });
});
