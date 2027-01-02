import {
  blockhash,
  compileTransaction,
  getAddressEncoder,
  getTransactionEncoder,
  lamports,
  signTransaction,
  type Address,
  type Instruction,
} from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { decodeCompleteProof } from "../../src/proofs/encoding.js";
import { encodeBinaryMetadata } from "../../src/proofs/metadata.js";
import { nextVerificationStep, verificationSpace, cancelVerificationInstruction } from "../../src/proofs/incremental.js";
import { planIncrementalProofExecution, planProofExecution } from "../../src/proofs/planner.js";
import { buildTransactionMessage } from "../../src/transactions.js";
import { BN, SYSTEM_PROGRAM, acct, customError, decodeAccount, deployFile, expectOk, fundedSigner, pda, type Deployed } from "../harness.js";
import { reference } from "../proof-f2.js";
import { cancelProofInstruction, nextProofUploadStep, PROOF_BUFFER_SPACE, type TemporaryStep } from "../../src/proofs/temporary.js";
import { planningInput } from "../proof-planning.js";

describe("temporary proof PDA against the compiled verifier", () => {
  let d: Deployed;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/proof-temporary.ts", import.meta.url)), { svm: new LiteSVM().withSigverify(true) });
  });

  async function put(name: string, address: Address, fields: Record<string, unknown>) {
    const data = await d.coder.accounts.encode(name, fields);
    d.svm.setAccount({ address, data, programAddress: d.programId, executable: false, lamports: lamports(10000000n), space: BigInt(data.length) });
  }

  async function setup(version: 0 | 1 = 0, profile: "utf8" | "binary-v1" = "utf8", sponsored = true, small = false) {
    d.svm.warpToSlot(150n);
    const standardProof = decodeCompleteProof(reference(small ? 23 : 64, small ? 32 : 4096).complete);
    const authority = await fundedSigner(d.svm);
    const payer = sponsored ? await fundedSigner(d.svm) : authority;

    const metadata =
      profile === "utf8"
        ? standardProof.metadata
        : encodeBinaryMetadata({ version: 1, sourceId: 1n, observationSequence: 70n, observedSlot: 140n, payload: Buffer.alloc(small ? 0 : 4064, 255) });
    const input = await planningInput(0, profile, { ...standardProof, metadata }, authority.address, d.programId);
    const [record] = await pda(d.programId, ["f1", authority.address]);
    const snapshot = input.claim.context.records[0];
    const bn = (n: bigint) => new BN(n.toString());
    await put("ClaimRecord", record, {
      authority: { toBuffer: () => Buffer.from(getAddressEncoder().encode(authority.address)) },
      network: [...snapshot.network],
      market: [...snapshot.market],
      checkpoint: [...snapshot.checkpoint],
      root: [...snapshot.root],
      depth: snapshot.depth,
      tree_version: 1,
      claimed: false,
    });
    const setEvidence = (policy = snapshot.policyVersion) =>
      put("MarketEvidence", snapshot.address, {
        market_id: bn(snapshot.marketId),
        checkpoint_sequence: bn(snapshot.checkpointSequence),
        policy_version: policy,
        tree_id: [...snapshot.treeId],
        root: [...snapshot.root],
        profile: profile === "utf8" ? 0 : 1,
        status: 1,
        valid_from_slot: bn(snapshot.validFromSlot),
        valid_until_slot: bn(snapshot.validUntilSlot),
      });
    const signers = sponsored ? [payer, authority] : [authority];

    await setEvidence();
    const rentLamports = d.svm.minimumBalanceForRentExemption(BigInt(PROOF_BUFFER_SPACE));
    const options = { programAddress: d.programId, nonce: 33n, expiresAtSlot: 190n, rentLamports, maxRentLamports: rentLamports, maxTransactions: 20 };
    const request = {
      ...input,
      version,
      mode: "fixed" as const,
      v0: { ...input.v0, computeUnitLimit: 400000 },
      maxWireBytes: small ? 900 : undefined,
      feePayer: payer.address,
      localSigners: signers.map((s) => s.address),
    };
    const result = await planProofExecution(request, options);
    if (result.status !== "temporary") throw new Error("Expected upload: " + JSON.stringify(result, (_, v) => (typeof v === "bigint" ? String(v) : v)));
    const plan = result.temporary;
    const read = () => ({ address: plan.buffer, ...acct(d.svm, plan.buffer) });
    const claimed = () => decodeAccount<{ claimed: boolean }>(d, d.svm, "ClaimRecord", record).claimed;
    const closed = () => expect(d.svm.getAccount(plan.buffer).exists).toBe(false);
    const balance = () => acct(d.svm, payer.address).lamports;
    async function send(step: Pick<TemporaryStep, "request" | "size">, change?: (ix: Instruction) => Instruction, keys = signers) {
      const instructions = change ? step.request.instructions.map(change) : step.request.instructions;
      const message = buildTransactionMessage({ ...step.request, instructions }, { blockhash: blockhash(d.svm.latestBlockhash()), lastValidBlockHeight: 500n });
      const tx = await signTransaction(
        keys.map((s) => s.keyPair),
        compileTransaction(message),
      );
      if (!change) expect(getTransactionEncoder().encode(tx).length).toBe(step.size.wireBytes);
      const res = d.svm.sendTransaction(tx);
      d.svm.expireBlockhash();
      return res;
    }
    return { plan, send, payer, read, claimed, closed, balance, request, options, setEvidence };
  }

  it.each([
    [0, "utf8", false],
    [1, "binary-v1", true],
  ] as const)("uploads and verifies 6248 bytes on v%i (%s)", async (version, profile, sponsored) => {
    const { plan, send, read, claimed, closed, balance } = await setup(version, profile, sponsored);
    expect(plan.proofBytes).toBe(6248);
    expectOk(await send(plan.open));
    expect(read().lamports).toBe(plan.rentLamports);
    for (const write of plan.writes) {
      expect(nextProofUploadStep(plan, read(), 150n)).toBe(write);
      expectOk(await send(write));
    }
    expect(nextProofUploadStep(plan, read(), 150n)).toBe(plan.finish);
    expect(claimed()).toBe(false);
    const before = balance();
    expectOk(await send(plan.finish));
    expect(balance()).toBe(before + plan.rentLamports - (sponsored ? 10000n : 5000n));
    expect(claimed()).toBe(true);
    closed();
    customError(await send(plan.open));
    closed();
  });

  function replace(index: number, address: Address) {
    return (ix: Instruction) => ({ ...ix, accounts: ix.accounts!.map((m, i) => (i === index ? { ...m, address } : m)) });
  }
  function edit(change: (data: Buffer) => void) {
    return (ix: Instruction) => {
      const data = Buffer.from(ix.data!);
      change(data);
      return { ...ix, data };
    };
  }

  it("rejects stale opens, excessive rent, gaps, repeated chunks and a changed policy at finish", async () => {
    const { plan, send, read, closed, claimed, setEvidence } = await setup();
    customError(
      await send(
        plan.open,
        edit((b) => b.writeBigUInt64LE(plan.rentLamports - 1n, 60)),
      ),
    );
    closed();
    await setEvidence(1);
    customError(await send(plan.open));
    closed();
    await setEvidence();
    expectOk(await send(plan.open));
    expect(await send(plan.open)).toBeInstanceOf(FailedTransactionMetadata);
    const [first, second] = plan.writes;
    customError(await send(second));
    customError(await send(first, (ix) => ({ ...ix, data: new Uint8Array([...ix.data!.subarray(0, 12), 0, 0, 0, 0]) })));
    expectOk(await send(first));
    customError(await send(first));
    customError(await send(plan.finish));
    expect(nextProofUploadStep(plan, read(), 150n)).toBe(second);
    for (const step of plan.writes.slice(1)) expectOk(await send(step));
    await setEvidence(1);
    customError(await send(plan.finish));
    expect(claimed()).toBe(false);
    expect(read().lamports).toBe(plan.rentLamports);
    expectOk(await send(plan.cancel));
    closed();
  });

  it("rejects substituted signers, wrong PDAs, redirected refunds and corrupt bytes", async () => {
    const { plan, send, payer, claimed, closed, read } = await setup();
    const other = await fundedSigner(d.svm);
    expectOk(await send(plan.open));
    customError(await send(plan.writes[0], replace(0, other.address), [payer, other]));
    customError(await send(plan.writes[0], replace(1, other.address)));
    customError(await send(plan.cancel, replace(0, other.address), [payer, other]));
    customError(await send(plan.cancel, replace(2, other.address)));
    expectOk(
      await send(
        plan.writes[0],
        edit((b) => (b[16] ^= 1)),
      ),
    );
    expect(() => nextProofUploadStep(plan, read(), 150n)).toThrow();
    for (const step of plan.writes.slice(1)) expectOk(await send(step));
    customError(await send(plan.finish));
    expect(claimed()).toBe(false);
    expectOk(await send(plan.cancel));
    closed();
  });

  it.each(["invalid UTF-8", "wrong sibling", "wrong length"] as const)("rechecks a digest-matching upload with %s", async (fault) => {
    const { plan, send, claimed } = await setup(0, "utf8", false);
    const bytes = Buffer.concat(plan.writes.map((w) => Buffer.from(w.request.instructions[0].data!.subarray(16))));
    if (fault === "invalid UTF-8") bytes[100] = 255;
    else if (fault === "wrong sibling") bytes[bytes.length - 1] ^= 1;
    else bytes.writeUInt32LE(4097, 96);
    const digest = createHash("sha256").update(bytes).digest();
    const nonce = Buffer.alloc(8);
    nonce.writeBigUInt64LE(plan.nonce);
    const [buffer] = await pda(d.programId, ["proof", plan.authority, digest, nonce]);
    expectOk(await send(plan.open, (ix) => replace(4, buffer)(edit((b) => digest.copy(b, 8))(ix))));
    for (const w of plan.writes) {
      expectOk(await send(w, (ix) => replace(1, buffer)(edit((b) => bytes.copy(b, 16, w.offset, w.offset + w.length))(ix))));
    }
    customError(await send(plan.finish, replace(3, buffer)));
    expect(claimed()).toBe(false);
    expectOk(await send(plan.cancel, replace(1, buffer)));
  });

  it.each([
    ["F1", "utf8"],
    ["F2", "utf8"],
    ["F1", "binary-v1"],
    ["F2", "binary-v1"],
  ] as const)("shares replay state with direct %s %s claims", async (format, profile) => {
    const { plan, send, request, claimed, closed } = await setup(0, profile, true, true);
    expectOk(await send(plan.open));
    for (const w of plan.writes) expectOk(await send(w));
    const direct = await planProofExecution({ ...request, version: 1, maxWireBytes: undefined, format });
    expectOk(await send(direct.selected!));
    expect(claimed()).toBe(true);
    customError(await send(plan.finish));
    expectOk(await send(plan.cancel));
    closed();
  });

  it("rolls back the claim and refund if a later instruction fails, then allows a retry", async () => {
    const { plan, request, options, send, claimed, closed, read } = await setup(1);
    const after = [{ programAddress: SYSTEM_PROGRAM, data: Uint8Array.of(255) }];
    const result = await planProofExecution({ ...request, after }, options);
    if (result.status !== "temporary") throw new Error("Expected upload with final batch");
    const batch = result.temporary;
    expectOk(await send(batch.open));
    for (const write of batch.writes) expectOk(await send(write));
    const failure = await send(batch.finish);
    if (!(failure instanceof FailedTransactionMetadata)) throw new Error("Invalid system instruction succeeded");
    expect(failure.meta().logs()).toContain("Program " + d.programId + " success");
    expect(claimed()).toBe(false);
    expect(read().lamports).toBe(plan.rentLamports);
    expect(nextProofUploadStep(plan, read(), 150n)).toBe(plan.finish);
    expectOk(await send(plan.finish));
    expect(claimed()).toBe(true);
    closed();
  });

  it("isolates concurrent uploads by nonce and lets only one consume the claim", async () => {
    const { plan, send, request, options, read, claimed, closed } = await setup(1);
    const result = await planProofExecution(request, { ...options, nonce: options.nonce + 1n });
    if (result.status !== "temporary") throw new Error("Expected another session");
    const second = result.temporary;
    expect(second.buffer).not.toBe(plan.buffer);
    for (const upload of [plan, second]) {
      expectOk(await send(upload.open));
      for (const step of upload.writes) expectOk(await send(step));
    }
    const account = read();
    expect(() => nextProofUploadStep(second, account, 150n)).toThrow();
    expect(() => nextProofUploadStep(plan, account, 149n)).toThrow();
    expect(() => nextProofUploadStep(plan, account, plan.expiresAtSlot)).toThrow();
    expect(() => nextProofUploadStep(plan, { ...account, programAddress: plan.funder }, 150n)).toThrow();
    for (const index of [0, 8, 40, 72, 104, 136, 144, 152, 156, 160]) {
      const data = account.data.slice();
      data[index] ^= 1;
      expect(() => nextProofUploadStep(plan, { ...account, data }, 150n)).toThrow();
    }
    expectOk(await send(second.finish));
    customError(await send(plan.finish));
    expect(claimed()).toBe(true);
    expectOk(await send(plan.cancel));
    closed();
  });

  it("expires at the exact slot and lets another signer return rent only to the original payer", async () => {
    const { plan, send, claimed, closed, balance, payer } = await setup();
    const other = await fundedSigner(d.svm);
    expectOk(await send(plan.open));
    for (const w of plan.writes) expectOk(await send(w));
    customError(await send(plan.finish, replace(4, other.address)));
    customError(await send(plan.finish, replace(0, other.address), [payer, other]));
    d.svm.warpToSlot(plan.expiresAtSlot);
    customError(await send(plan.finish));
    customError(await send(plan.writes[0]));
    expect(claimed()).toBe(false);
    const cleanup = { ...plan.cancel, request: { ...plan.cancel.request, feePayer: other.address } };
    const before = balance();
    customError(await send(cleanup, (ix) => replace(0, other.address)(replace(2, other.address)(ix)), [other]));
    expectOk(await send(cleanup, () => cancelProofInstruction(plan, other.address), [other]));
    expect(balance()).toBe(before + plan.rentLamports);
    closed();
  });

  async function incremental(version: 0 | 1 = 0, profile: "utf8" | "binary-v1" = "utf8", sponsored = true, small = false) {
    const base = await setup(version, profile, sponsored, small);
    const { request, options } = base;
    const space = verificationSpace(request.claim.proof.metadata.length);
    const rentLamports = d.svm.minimumBalanceForRentExemption(BigInt(space));
    const policy = { ...options, rentLamports, maxRentLamports: rentLamports, maxTransactions: 40, maxSiblingsPerStep: 11 };
    const result = await planIncrementalProofExecution(request, policy);
    if (!result.selected) throw new Error(JSON.stringify(result.failures));
    const session = result.selected;
    const checkpoint = () => ({ address: session.progress, ...acct(d.svm, session.progress) });
    const resume = () => nextVerificationStep(session, checkpoint(), 150n);
    return { ...base, session, checkpoint, resume, policy };
  }
  it.each([
    [0, "utf8", false],
    [1, "binary-v1", true],
  ] as const)("resumes every metadata and Merkle step on v%i (%s)", async (version, profile, sponsored) => {
    const { session, send, checkpoint, claimed, balance, resume } = await incremental(version, profile, sponsored);
    expectOk(await send(session.open));
    expect(checkpoint().lamports).toBe(session.rentLamports);
    for (const step of [...session.writes, ...session.advances]) {
      expect(resume()).toBe(step);
      expectOk(await send(step));
      expect(claimed()).toBe(false);
    }
    expect(resume()).toBe(session.finish);
    const before = balance();
    expectOk(await send(session.finish));
    expect(claimed()).toBe(true);
    expect(balance()).toBe(before + session.rentLamports - (sponsored ? 10000n : 5000n));
    expect(d.svm.getAccount(session.progress).exists).toBe(false);
    customError(await send(session.open));
  });

  it("rejects gaps, forged commitments and duplicate advances, then resumes from a fresh plan", async () => {
    const { session: s, request, policy, checkpoint, send, resume, claimed, setEvidence, payer } = await incremental();
    const other = await fundedSigner(d.svm);
    customError(
      await send(
        s.open,
        edit((b) => b.writeBigUInt64LE(s.rentLamports - 1n, 120)),
      ),
    );
    expect(d.svm.getAccount(s.progress).exists).toBe(false);
    await setEvidence(42);
    customError(await send(s.open));
    await setEvidence();
    expectOk(await send(s.open));
    expect(await send(s.open)).toBeInstanceOf(FailedTransactionMetadata);
    const [first, second] = s.advances;
    customError(await send(first));
    customError(await send(s.writes[1]));
    expectOk(await send(s.writes[0]));
    customError(await send(s.writes[0]));
    const saved = checkpoint();
    const tampered = saved.data.slice();
    tampered[233] ^= 1;
    expect(() => nextVerificationStep(s, { ...saved, data: tampered }, 150n)).toThrow();
    for (const step of s.writes.slice(1, -1)) expectOk(await send(step));
    const last = s.writes.at(-1)!;
    customError(
      await send(
        last,
        edit((b) => (b[16] ^= 1)),
      ),
    );
    expect(resume()).toBe(last);
    expectOk(await send(last));
    customError(await send(last));
    customError(await send(second));
    customError(await send(first, replace(0, other.address), [payer, other]));
    customError(await send(first, replace(3, other.address)));
    customError(
      await send(
        first,
        edit((b) => (b[12] ^= 1)),
      ),
    );
    customError(
      await send(
        first,
        edit((b) => (b[48] ^= 1)),
      ),
    );
    expect(resume()).toBe(first);
    expectOk(await send(first));
    customError(await send(first));
    customError(await send(s.finish));
    expect(claimed()).toBe(false);
    const restored = (await planIncrementalProofExecution(request, policy)).selected!;
    const account = checkpoint();
    expect(nextVerificationStep(restored, account, 155n, 154n)).toBe(restored.advances[1]);
    const simulated = (await planIncrementalProofExecution({ ...request, mode: "prepare" }, policy)).selected!;
    expect(nextVerificationStep(simulated, account, 155n, 154n).preparation?.minContextSlot).toBe(155n);
    expect(simulated.advances[1].preparation?.minContextSlot).toBe(150n);
    expect(() => nextVerificationStep(restored, account, 153n, 154n)).toThrow();
    expect(() => nextVerificationStep(s, { ...account, programAddress: payer.address }, 150n)).toThrow();
    expect(() => nextVerificationStep(s, { ...account, address: payer.address }, 150n)).toThrow();
    expect(() => nextVerificationStep(s, { ...account, data: account.data.slice(1) }, 150n)).toThrow();
    for (const index of [0, 8, 40, 72, 104, 136, 168, 200, 208, 216, 220, 224, 228, 229]) {
      const data = account.data.slice();
      data[index] ^= 1;
      expect(() => nextVerificationStep(s, { ...account, data }, 150n)).toThrow();
    }
    await setEvidence(42);
    customError(await send(second));
    await setEvidence();
    for (const step of restored.advances.slice(1)) expectOk(await send(step));
    customError(await send(s.finish, replace(4, other.address)));
    customError(await send(s.finish, replace(0, other.address), [payer, other]));
    await setEvidence(42);
    customError(await send(s.finish));
    expect(claimed()).toBe(false);
    await setEvidence();
    expectOk(await send(restored.finish));
    expect(claimed()).toBe(true);
  });

  it("checks the final root even if an authority committed to a different path", async () => {
    const { session: s, send, claimed } = await incremental(0, "utf8", false, true);
    const hash = (...parts: (Buffer | string)[]) => {
      const h = createHash("sha256");
      for (const part of parts) h.update(part);
      return h.digest();
    };
    let tail = hash("proof-end-v1");
    const chunks = s.advances.map((step) => Buffer.from(step.request.instructions[0].data!));
    chunks.at(-1)![48] ^= 1;
    for (const chunk of [...chunks].reverse()) {
      tail.copy(chunk, 12);
      tail = hash("proof-chunk-v1", chunk.subarray(8, 12), tail, chunk.subarray(48));
    }
    const commitment = hash("proof-session-v1", Buffer.from(s.binding), Buffer.from(s.metadataDigest), tail);
    const nonce = Buffer.alloc(8);
    nonce.writeBigUInt64LE(s.nonce);
    const [address] = await pda(d.programId, ["verify", s.authority, commitment, nonce]);
    expectOk(await send(s.open, (ix) => replace(4, address)(edit((b) => tail.copy(b, 72))(ix))));
    for (const step of s.writes) expectOk(await send(step, replace(3, address)));
    for (const [i, step] of s.advances.entries()) {
      const res = await send(step, (ix) => replace(3, address)({ ...ix, data: chunks[i] }));
      if (i === chunks.length - 1) customError(res);
      else expectOk(res);
    }
    customError(await send(s.finish, replace(3, address)));
    expect(claimed()).toBe(false);
    expectOk(await send(s.cancel, replace(1, address)));
  });

  it("protects cancellation and returns expired rent only to the original sponsor", async () => {
    const { session: s, send, claimed, balance, checkpoint, payer } = await incremental(1, "binary-v1");
    const other = await fundedSigner(d.svm);
    expectOk(await send(s.open));
    for (const w of s.writes) expectOk(await send(w));
    expectOk(await send(s.advances[0]));
    customError(await send(s.cancel, replace(0, other.address), [payer, other]));
    customError(await send(s.cancel, replace(2, other.address)));
    d.svm.warpToSlot(s.expiresAtSlot);
    expect(() => nextVerificationStep(s, checkpoint(), s.expiresAtSlot)).toThrow();
    customError(await send(s.advances[1]));
    const before = balance();
    const cleanup = { ...s.cancel, request: { ...s.cancel.request, feePayer: other.address } };
    expectOk(await send(cleanup, () => cancelVerificationInstruction(s, other.address), [other]));
    expect(balance()).toBe(before + s.rentLamports);
    expect(claimed()).toBe(false);
    expect(d.svm.getAccount(s.progress).exists).toBe(false);
  });

  it.each(["direct", "buffer", "incremental"] as const)("prevents a second claim after a competing %s claim", async (route) => {
    const { session: s, plan, request, policy, send, claimed } = await incremental(0, "binary-v1", true, true);
    expectOk(await send(s.open));
    for (const step of [...s.writes, ...s.advances]) expectOk(await send(step));
    if (route === "direct") {
      const direct = await planProofExecution({ ...request, version: 1, format: "F2", maxWireBytes: undefined });
      expectOk(await send(direct.selected!));
    } else if (route === "buffer") {
      for (const step of [plan.open, ...plan.writes, plan.finish]) expectOk(await send(step));
    } else {
      const second = (await planIncrementalProofExecution(request, { ...policy, nonce: policy.nonce + 1n })).selected!;
      expect(second.progress).not.toBe(s.progress);
      for (const step of [second.open, ...second.writes, ...second.advances, second.finish]) expectOk(await send(step));
    }
    customError(await send(s.finish));
    expect(claimed()).toBe(true);
    expectOk(await send(s.cancel));
    expect(d.svm.getAccount(s.progress).exists).toBe(false);
  });

  it("retains the verified root for a retry if the final batch rolls back", async () => {
    const { session: s, request, policy, send, claimed, resume } = await incremental(1);
    const after = [{ programAddress: SYSTEM_PROGRAM, data: Uint8Array.of(255) }];
    const batch = (await planIncrementalProofExecution({ ...request, after }, policy)).selected!;
    for (const step of [batch.open, ...batch.writes, ...batch.advances]) expectOk(await send(step));
    const failed = await send(batch.finish);
    if (!(failed instanceof FailedTransactionMetadata)) throw new Error("Expected invalid system instruction");
    expect(failed.meta().logs()).toContain("Program " + d.programId + " success");
    expect(claimed()).toBe(false);
    expect(resume()).toBe(s.finish);
    expectOk(await send(s.finish));
    expect(claimed()).toBe(true);
  });
});
