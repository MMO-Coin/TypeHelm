import {
  AccountRole,
  blockhash,
  compileTransaction,
  getAddressEncoder,
  getTransactionEncoder,
  lamports,
  signTransaction,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { CHECKPOINT_SPACE, closeCheckpointInstruction } from "../../src/proofs/checkpoint.js";
import { planCheckpointClaim, planCheckpointPublication, planProofExecution } from "../../src/proofs/planner.js";
import type { TemporaryStep } from "../../src/proofs/temporary.js";
import { buildTransactionMessage } from "../../src/transactions.js";
import { BN, acct, customError, decodeAccount, deployFile, expectOk, fundedSigner, pda, send, type Deployed } from "../harness.js";
import { checkpointPair, observationOnly, type CheckpointInput } from "../proof-checkpoint.js";

describe("authenticated checkpoint reuse in the compiled verifier", () => {
  let d: Deployed;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/proof-temporary.ts", import.meta.url)), { svm: new LiteSVM().withSigverify(true) });
  });

  async function seed(input: CheckpointInput, recordChanges: Record<string, unknown> = {}, evidenceChanges: Record<string, unknown> = {}) {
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
      ...recordChanges,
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
      ...evidenceChanges,
    });
    return () => decodeAccount<{ claimed: boolean }>(d, d.svm, "ClaimRecord", record).claimed;
  }

  async function signed(step: Pick<TemporaryStep, "request" | "size">, signers: KeyPairSigner[], edit?: (ix: Instruction) => Instruction) {
    const instructions = edit ? step.request.instructions.map(edit) : step.request.instructions;
    const message = buildTransactionMessage({ ...step.request, instructions }, { blockhash: blockhash(d.svm.latestBlockhash()), lastValidBlockHeight: 500n });
    const tx = await signTransaction(
      signers.map((s) => s.keyPair),
      compileTransaction(message),
    );
    if (!edit) expect(getTransactionEncoder().encode(tx).length).toBe(step.size.wireBytes);
    return tx;
  }

  async function submit(...args: Parameters<typeof signed>) {
    const result = d.svm.sendTransaction(await signed(...args));
    d.svm.expireBlockhash();
    return result;
  }

  async function setup(profile: "utf8" | "binary-v1" = "utf8", version: 0 | 1 = 0) {
    d.svm.warpToSlot(150n);
    const first = await fundedSigner(d.svm),
      second = await fundedSigner(d.svm),
      sponsor = await fundedSigner(d.svm);
    const [a, b] = await checkpointPair(profile, first.address, second.address, d.programId);
    const claimedA = await seed(a),
      claimedB = await seed(b);
    const settings = { version, mode: "fixed" as const };
    const rentLamports = d.svm.minimumBalanceForRentExemption(BigInt(CHECKPOINT_SPACE));
    const options = { programAddress: d.programId, rentLamports, maxRentLamports: rentLamports };
    const funding = [sponsor, first];
    const pub = (await planCheckpointPublication({ ...a, ...settings, feePayer: sponsor.address, localSigners: funding.map((s) => s.address) }, options))
      .selected!;
    const read = () => ({ address: pub.cache, ...acct(d.svm, pub.cache), executable: false, slot: 150n });
    const publish = async () => expectOk(await submit(pub, funding));
    const claim = async (input: CheckpointInput) => (await planCheckpointClaim({ ...observationOnly(input), ...settings }, read())).selected!;
    return { a, b, first, second, sponsor, claimedA, claimedB, funding, pub, read, publish, claim };
  }

  it.each([
    ["utf8", 0],
    ["binary-v1", 1],
  ] as const)("shares one read-only subtree between two %s claimants on v%i", async (profile, version) => {
    const { a, b, first, second, claimedA, claimedB, funding, pub, read, publish, claim } = await setup(profile, version);
    const publication = await publish();
    const original = read();
    expect(original.data.length).toBe(CHECKPOINT_SPACE);
    expect(original.lamports).toBe(pub.rentLamports);
    expect(claimedA()).toBe(false);
    expect(await submit(pub, funding)).toBeInstanceOf(FailedTransactionMetadata);
    const direct = (await planProofExecution({ ...a, version, mode: "fixed", format: "F2" })).selected!;
    const one = await claim(a),
      two = await claim(b);
    for (const step of [one, two]) {
      expect(step.cache).toBe(pub.cache);
      expect(step.request.instructions[0].accounts![3]).toEqual({ address: pub.cache, role: AccountRole.READONLY });
    }
    const simulated = d.svm.simulateTransaction(await signed(direct, [first]));
    expect(simulated).not.toBeInstanceOf(FailedTransactionMetadata);
    const hit = expectOk(await submit(one, [first]));
    const metrics = {
      version,
      profile,
      publishBytes: pub.size.wireBytes,
      directBytes: direct.size.wireBytes,
      cachedBytes: one.size.wireBytes,
      publishCU: Number(publication.computeUnitsConsumed()),
      directCU: Number(simulated.meta().computeUnitsConsumed()),
      cachedCU: Number(hit.computeUnitsConsumed()),
    };
    expect(metrics.cachedBytes).toBeLessThan(metrics.directBytes);
    expect(metrics.cachedCU).toBeGreaterThan(0);
    console.log("Checkpoint measurement", JSON.stringify(metrics));
    expect(claimedA()).toBe(true);
    expect(claimedB()).toBe(false);
    customError(await submit(direct, [first]));
    customError(await submit(one, [first]));
    expectOk(await submit(two, [second]));
    expect(claimedB()).toBe(true);
    expect(read()).toEqual(original);
  });

  function mutate(offset: number) {
    return (ix: Instruction) => {
      const data = Buffer.from(ix.data!);
      data[offset] ^= 1;
      return { ...ix, data };
    };
  }
  function replace(index: number, address: Address) {
    return (ix: Instruction) => ({ ...ix, accounts: ix.accounts!.map((m, i) => (i === index ? { ...m, address } : m)) });
  }

  it("rejects invalid market paths, scope, framing, rent and PDA before publication", async () => {
    const { pub, funding, publish, sponsor, claimedA } = await setup();
    for (const offset of [8, 40, 80, 84, 531]) {
      customError(await submit(pub, funding, mutate(offset)));
      expect(d.svm.getAccount(pub.cache).exists).toBe(false);
    }
    customError(
      await submit(pub, funding, (ix) => {
        const data = Buffer.from(ix.data!);
        data.writeBigUInt64LE(pub.rentLamports - 1n, 72);
        return { ...ix, data };
      }),
    );
    expect(d.svm.getAccount(pub.cache).exists).toBe(false);
    customError(await submit(pub, funding, replace(4, sponsor.address)));
    await publish();
    expect(claimedA()).toBe(false);
  });

  it("rejects mismatched observations, account substitution, writable promotion and trailing data", async () => {
    const { a, first, second, publish, claim, claimedA, read } = await setup();
    await publish();
    const original = read();
    const selected = await claim(a);
    for (const offset of [12, 44, 48, 335]) customError(await submit(selected, [first], mutate(offset)));
    customError(await submit(selected, [first], (ix) => ({ ...ix, data: new Uint8Array([...ix.data!, 0]) })));
    customError(
      await submit(selected, [first], (ix) => ({ ...ix, accounts: ix.accounts!.map((m, i) => (i === 3 ? { ...m, role: AccountRole.WRITABLE } : m)) })),
    );
    customError(await submit(selected, [first], replace(3, second.address)));
    customError(await submit(selected, [second, first], replace(0, second.address)));
    expect(claimedA()).toBe(false);
    expect(read()).toEqual(original);
    expectOk(await submit(selected, [first]));
  });

  it("rechecks each claim's live context, even when the cached root still matches", async () => {
    const { b, second, publish, claim, claimedB } = await setup();
    await publish();
    const selected = await claim(b);
    const tag = Array(32).fill(56);
    for (const change of [{ network: tag }, { market: tag }, { checkpoint: tag }, { tree_version: 2 }, { depth: 22 }, { root: tag }]) {
      await seed(b, change);
      customError(await submit(selected, [second]));
    }
    for (const change of [
      { market_id: new BN(1) },
      { checkpoint_sequence: new BN(2) },
      { policy_version: 3 },
      { tree_id: tag },
      { profile: 1 },
      { status: 2 },
      { root: tag },
      { valid_from_slot: new BN(90) },
      { valid_until_slot: new BN(199) },
    ]) {
      await seed(b, {}, change);
      customError(await submit(selected, [second]));
      expect(claimedB()).toBe(false);
    }
    await seed(b, { root: tag }, { root: tag });
    customError(await submit(selected, [second]));
    await seed(b);
    const direct = (await planProofExecution({ ...b, version: 1, mode: "fixed" })).selected!;
    expectOk(await submit(direct, [second]));
    customError(await submit(selected, [second]));
  });

  it("prevents early eviction and lets anyone return expired rent only to the sponsor", async () => {
    const { a, first, second, sponsor, pub, read, publish, claim, claimedA } = await setup();
    await publish();
    const selected = await claim(a);
    const snapshot = { ...read(), slot: 200n };
    const cleanup = await closeCheckpointInstruction(d.programId, snapshot, second.address);
    customError(await send(d.svm, second, [cleanup]));
    d.svm.warpToSlot(200n);
    customError(await submit(selected, [first]));
    expect(claimedA()).toBe(false);
    customError(await send(d.svm, second, [replace(2, first.address)(cleanup)]));
    const before = acct(d.svm, sponsor.address).lamports;
    expectOk(await send(d.svm, second, [cleanup]));
    expect(acct(d.svm, sponsor.address).lamports).toBe(before + pub.rentLamports);
    expect(d.svm.getAccount(pub.cache).exists).toBe(false);
  });
});
