import {
  blockhash,
  compileTransaction,
  getAddressEncoder,
  getTransactionEncoder,
  lamports,
  signTransaction,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { CHECKPOINT_SPACE } from "../../src/proofs/checkpoint.js";
import { decodeCompleteProof } from "../../src/proofs/encoding.js";
import { nextVerificationStep, verificationSpace } from "../../src/proofs/incremental.js";
import { planCheckpointPublication, planHybridProofExecution } from "../../src/proofs/planner.js";
import { nextProofUploadStep, PROOF_BUFFER_SPACE, type TemporaryStep } from "../../src/proofs/temporary.js";
import { buildTransactionMessage } from "../../src/transactions.js";
import { BN, acct, decodeAccount, deployFile, expectOk, fundedSigner, pda, type Deployed } from "../harness.js";
import { checkpointPair, observationOnly, type CheckpointInput } from "../proof-checkpoint.js";

import { reference } from "../proof-f2.js";
import { planningInput } from "../proof-planning.js";

describe("hybrid execution against the compiled proof verifier", () => {
  let d: Deployed;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/proof-temporary.ts", import.meta.url)), { svm: new LiteSVM().withSigverify(true) });
    d.svm.warpToSlot(150n);
  });

  async function seed(input: CheckpointInput) {
    const { authority, profile, context } = input.claim;
    const [record] = await pda(d.programId, ["f1", authority]);
    const e = context.records[0];
    const bn = (n: bigint) => new BN(n.toString());
    async function put(name: string, address: Address, fields: Record<string, unknown>) {
      const data = await d.coder.accounts.encode(name, fields);
      d.svm.setAccount({ address, data, programAddress: d.programId, executable: false, lamports: lamports(10000000n), space: BigInt(data.length) });
    }
    await put("ClaimRecord", record, {
      authority: { toBuffer: () => Buffer.from(getAddressEncoder().encode(authority)) },
      network: [...e.network],
      market: [...e.market],
      checkpoint: [...e.checkpoint],
      root: [...e.root],
      depth: e.depth,
      tree_version: 1,
      claimed: false,
    });
    await put("MarketEvidence", e.address, {
      market_id: bn(e.marketId),
      checkpoint_sequence: bn(e.checkpointSequence),
      policy_version: e.policyVersion,
      tree_id: [...e.treeId],
      root: [...e.root],
      profile: profile === "utf8" ? 0 : 1,
      status: 1,
      valid_from_slot: bn(e.validFromSlot),
      valid_until_slot: bn(e.validUntilSlot),
    });
    return () => decodeAccount<{ claimed: boolean }>(d, d.svm, "ClaimRecord", record).claimed;
  }

  async function submit(step: Pick<TemporaryStep, "request" | "size">, signer: KeyPairSigner) {
    const message = buildTransactionMessage(step.request, { blockhash: blockhash(d.svm.latestBlockhash()), lastValidBlockHeight: 500n });
    const tx = await signTransaction([signer.keyPair], compileTransaction(message));
    expect(getTransactionEncoder().encode(tx).length).toBe(step.size.wireBytes);
    const result = d.svm.sendTransaction(tx);
    d.svm.expireBlockhash();
    return result;
  }

  function funding(space: number) {
    const rentLamports = d.svm.minimumBalanceForRentExemption(BigInt(space));
    return { programAddress: d.programId, rentLamports, maxRentLamports: rentLamports, nonce: 1n, expiresAtSlot: 190n, maxTransactions: 40 };
  }

  it.each([
    [0, 1080, "F2"],
    [1, 4096, "F1"],
  ] as const)("executes the auto-selected direct packet on v%i", async (version, maxWireBytes, format) => {
    const signer = await fundedSigner(d.svm);
    const input = await planningInput(0, "utf8", undefined, signer.address, d.programId);
    const claimed = await seed(input);
    const { selected } = await planHybridProofExecution({ ...input, mode: "fixed", version, maxWireBytes });
    if (selected?.route !== "direct") throw new Error("Expected direct execution");
    expect(selected.format).toBe(format);
    expectOk(await submit(selected.plan, signer));
    expect(claimed()).toBe(true);
  });

  it("uses a confirmed publication for another beneficiary and rejects a direct replay", async () => {
    const first = await fundedSigner(d.svm),
      second = await fundedSigner(d.svm);
    const [a, b] = await checkpointPair("binary-v1", first.address, second.address, d.programId);
    const claimedA = await seed(a),
      claimedB = await seed(b);
    const pub = (await planCheckpointPublication({ ...a, mode: "fixed" }, funding(CHECKPOINT_SPACE))).selected!;
    expectOk(await submit(pub, first));
    const checkpoint = { address: pub.cache, ...acct(d.svm, pub.cache), executable: false, slot: 150n };
    const { selected } = await planHybridProofExecution({ ...observationOnly(b), mode: "fixed" }, { checkpoint });
    if (selected?.route !== "checkpoint") throw new Error("Expected cache reuse");
    expectOk(await submit(selected.plan, second));
    expect(claimedA()).toBe(false);
    expect(claimedB()).toBe(true);
    const replay = (await planHybridProofExecution({ ...b, mode: "fixed", version: 1 })).selected;
    if (replay?.route !== "direct") throw new Error("Expected direct replay attempt");
    expect(await submit(replay.plan, second)).toBeInstanceOf(FailedTransactionMetadata);
  });

  it.each([
    [1, "temporary"],
    [0, "incremental"],
  ] as const)("resumes a maximum proof on v%i and consumes the claim only at finish", async (version, route) => {
    const signer = await fundedSigner(d.svm);
    const input = await planningInput(0, "utf8", decodeCompleteProof(reference(64, 4096).complete), signer.address, d.programId);
    const claimed = await seed(input);
    const request = { ...input, version, mode: "fixed" as const, v0: { ...input.v0, computeUnitLimit: 400000 } };
    const { selected } = await planHybridProofExecution(request, {
      temporary: funding(PROOF_BUFFER_SPACE),
      incremental: { ...funding(verificationSpace(4096)), maxSiblingsPerStep: 16 },
      maxSiblingsPerInstruction: route === "incremental" ? 8 : undefined,
    });
    if (selected?.route !== route) throw new Error("Unexpected session route");
    const address = selected.route === "temporary" ? selected.plan.buffer : selected.plan.progress;
    const steps = [selected.plan.open, ...selected.plan.writes, ...(selected.route === "incremental" ? selected.plan.advances : []), selected.plan.finish];
    expect(steps).toHaveLength(selected.transactionCount);
    expect(steps.reduce((n, s) => n + s.size.wireBytes, 0)).toBe(selected.totalWireBytes);
    for (const step of steps) {
      expect(claimed()).toBe(false);
      if (step !== selected.plan.open) {
        const state = { address, ...acct(d.svm, address) };
        const next = selected.route === "temporary" ? nextProofUploadStep(selected.plan, state, 150n) : nextVerificationStep(selected.plan, state, 150n);
        expect(next).toBe(step);
      }
      expectOk(await submit(step, signer));
    }
    expect(claimed()).toBe(true);
    expect(d.svm.getAccount(address).exists).toBe(false);
  });
});
