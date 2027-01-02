import {
  AccountRole,
  blockhash,
  compileTransaction,
  getAddressEncoder,
  lamports,
  signTransaction,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, it, expect } from "vitest";
import { createOwnership, debitInstruction, historicalClaimInstruction, type OwnershipPolicy } from "../../src/authorization/ownership.js";
import { activateMigration, migrateAuthority, migrationDigest } from "../../src/authorization/migration.js";
import { cancelMigration, requestMigration, reviewMigration } from "../../src/authorization/recovery.js";
import { decodeCompleteProof } from "../../src/proofs/encoding.js";
import { computeProofRoot, hashBinaryProofLeaf } from "../../src/proofs/hashing.js";
import { buildTransactionMessage } from "../../src/transactions/message.js";
import { acct, BN, customError, decodeAccount, deployFile, expectOk, fundedSigner, type Deployed } from "../harness.js";
import { rootFor, standard } from "../proof-f1.js";
import { compactStandard, context, key, selectors } from "../proof-f2.js";

const bn = (value: bigint) => new BN(value.toString());
const pk = (value: Address) => ({ toBuffer: () => Buffer.from(getAddressEncoder().encode(value)) });
const replace = (ix: Instruction, index: number, address: Address, role?: AccountRole): Instruction => ({
  ...ix,
  accounts: ix.accounts!.map((a, i) => (i === index ? { ...a, address, role: role ?? a.role } : a)),
});

describe("stable ownership v1 in LiteSVM", () => {
  let d: Deployed;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/ownership-migration.ts", import.meta.url)), { svm: new LiteSVM().withSigverify(true) });
  });
  function rejected(result: Parameters<typeof customError>[0], message: string) {
    expect(customError(result)).toBe(d.idl.errors!.find((e) => e.msg === message)!.code);
  }
  async function setup(profile: OwnershipPolicy["profile"] = "standard", version: 0 | 1 = 0) {
    const { svm, programId } = d;
    const [old, next, guardian, other, ...members] = await Promise.all(Array.from({ length: profile === "institutional" ? 13 : 4 }, () => fundedSigner(svm)));
    const policy: OwnershipPolicy =
      profile === "protected"
        ? { profile, guardian: guardian.address, delaySlots: 5n }
        : profile === "institutional"
          ? { profile, members: members.map((m) => m.address), delaySlots: 5n }
          : { profile };
    const config = { programAddress: programId, origin: old.address, genesisHash: key(98), policyVersion: 7n, policy };
    const id = await createOwnership(config);
    const warp = (slot: bigint) => svm.warpToSlot(slot);
    warp(150n);
    const target = { destination: next.address, expiresAtSlot: 190n };
    const snapshot = () => ({ address: id.address, ...acct(svm, id.address), genesisHash: config.genesisHash, slot: svm.getClock().slot });
    const state = () => id.read(snapshot());
    async function sign(ix: Instruction | Instruction[], ...signers: KeyPairSigner[]) {
      const common = { feePayer: signers[0].address, instructions: Array.isArray(ix) ? ix : [ix] };
      const msg = buildTransactionMessage(version === 0 ? common : { ...common, version, computeUnitLimit: 500000, loadedAccountsDataSizeLimit: 8000000 }, {
        blockhash: blockhash(svm.latestBlockhash()),
        lastValidBlockHeight: 500n,
      });
      return signTransaction(
        signers.map((s) => s.keyPair),
        compileTransaction(msg),
      );
    }
    async function send(ix: Instruction | Instruction[], ...signers: KeyPairSigner[]) {
      const result = svm.sendTransaction(await sign(ix, ...signers));
      svm.expireBlockhash();
      return result;
    }
    async function put(name: string, address: Address, fields: Record<string, unknown>) {
      const data = await d.coder.accounts.encode(name, fields);
      svm.setAccount({ address, data, programAddress: programId, executable: false, lamports: lamports(10000000n), space: BigInt(data.length) });
    }
    expectOk(await send(id.enroll(), old, ...(profile === "protected" ? [guardian] : [])));
    await put("Position", id.positionAddress, {
      ownership: pk(id.address),
      principal: bn(500n),
      shares: bn(12n),
      rewards: bn(81n),
      reward_since: bn(42n),
      refund: bn(195n),
      vesting: bn(1000n),
      maturity: bn(1234n),
      rent_recipient: pk(other.address),
      debit_nonce: bn(0n),
    });
    const position = () => Buffer.from(acct(svm, id.positionAddress).data);
    async function seedClaim(binary = false, claimed = false) {
      const full = decodeCompleteProof(standard);
      const metadata = binary
        ? Buffer.from(JSON.parse(readFileSync(new URL("../fixtures/transactions/proof-metadata.json", import.meta.url), "utf8")).vectors[0].metadata, "hex")
        : full.metadata;
      const proof = { ...full, metadata };
      const treeId = Buffer.alloc(32, 7);
      const root = binary
        ? computeProofRoot(hashBinaryProofLeaf(old.address, proof, { ...selectors, programAddress: programId, treeId, treeVersion: 1 }), proof.siblings)
        : rootFor(old.address);
      await put("ClaimRecord", id.claimAddress, {
        authority: pk(old.address),
        network: [...proof.network],
        market: [...proof.market],
        checkpoint: [...proof.checkpoint],
        root: [...root],
        depth: proof.siblings.length,
        tree_version: 1,
        claimed,
      });
      await put("MarketEvidence", id.evidenceAddress, {
        market_id: bn(selectors.marketId),
        checkpoint_sequence: bn(selectors.checkpointSequence),
        policy_version: selectors.policyVersion,
        tree_id: [...treeId],
        root: [...root],
        profile: binary ? 1 : 0,
        status: 1,
        valid_from_slot: bn(100n),
        valid_until_slot: bn(200n),
      });
      const ctx = context();
      const expected = { ...ctx.expected, root, programAddress: programId, recordAddress: id.evidenceAddress };
      const records = [{ ...ctx.records[0], root, address: id.evidenceAddress, owner: programId }];
      return {
        proof,
        authority: old.address,
        programAddress: programId,
        profile: binary ? "binary-v1" : "utf8",
        claimed: false,
        verifier: "evidence",
        context: { ...ctx, expected, records },
      } as const;
    }
    const claimed = () => decodeAccount<{ claimed: boolean }>(d, svm, "ClaimRecord", id.claimAddress).claimed;
    return { config, id, snapshot, state, warp, old, next, guardian, other, members, target, position, sign, send, seedClaim, claimed };
  }

  it.each([0, 1] as const)("rotates on v%i without moving any economic fields and invalidates old debits", async (version) => {
    const { id, old, next, state, send, target, position } = await setup("standard", version);
    const original = position();
    const debit = debitInstruction(state(), 0n, 7n);
    const change = migrateAuthority(state(), target);
    expectOk(await send(change, old, next));
    expect(state()).toMatchObject({ address: id.address, origin: old.address, authority: next.address, generation: 1n, pending: null });
    expect(position()).toEqual(original);
    rejected(await send(change, old, next), "stale generation");
    rejected(await send(debit, old), "stale generation");
    const current = debitInstruction(state(), 0n, 7n);
    rejected(await send(replace(current, 0, old.address), old), "wrong authority");
    expectOk(await send(current, next));
    expect(decodeAccount<{ principal: BN }>(d, d.svm, "Position", id.positionAddress).principal.toString()).toBe("493");
    rejected(await send(current, next), "wrong position or nonce");
  });

  it("requires the current signer, destination control, pinned policy and exclusive expiry", async () => {
    const { old, next, other, state, send, target, warp } = await setup();
    const change = migrateAuthority(state(), target);
    rejected(await send(replace(change, 0, other.address), other, next), "wrong authority");
    expect(await send(replace(change, 1, next.address, AccountRole.READONLY), old)).toBeInstanceOf(FailedTransactionMetadata);
    const data = Uint8Array.from(change.data!);
    data[8] ^= 1;
    rejected(await send({ ...change, data }, old, next), "wrong policy");
    warp(190n);
    rejected(await send(change, old, next), "expired migration");
    expect(state().generation).toBe(0n);
  });

  it("rolls back an otherwise valid change when a later instruction fails", async () => {
    const { old, next, state, target, send, position, snapshot } = await setup();
    const before = snapshot().data.slice(),
      economic = position();
    const fail = debitInstruction({ ...state(), generation: 1n, authority: next.address }, 0n, 501n);
    rejected(await send([migrateAuthority(state(), target), fail], old, next), "invalid debit");
    expect(snapshot().data).toEqual(before);
    expect(position()).toEqual(economic);
    expectOk(await send(debitInstruction(state(), 0n, 1n), old));
  });

  it("keeps ownership after inactivity and prevents replay when a wallet returns", async () => {
    const { old, next, state, target, send, warp, position } = await setup();
    const before = position(),
      stale = debitInstruction(state(), 0n, 5n);
    warp(400000000n);
    const expiresAtSlot = 400000100n;
    expectOk(await send(migrateAuthority(state(), { ...target, expiresAtSlot }), old, next));
    expectOk(await send(migrateAuthority(state(), { destination: old.address, expiresAtSlot }), next, old));
    rejected(await send(stale, old), "stale generation");
    expect(state().generation).toBe(2n);
    expect(position()).toEqual(before);
  });

  it.each([false, true])("verifies mapped F1 and F2 against the original authority with binary=%s", async (binary) => {
    const { old, next, state, send, target, seedClaim, claimed } = await setup("standard", binary ? 1 : 0);
    const claim = await seedClaim(binary);
    expectOk(await send(migrateAuthority(state(), target), old, next));
    const f1 = await historicalClaimInstruction(state(), claim, "F1");
    const f2 = await historicalClaimInstruction(state(), claim, "F2");
    if (!binary) {
      expect(Buffer.from(f1.data!.slice(48))).toEqual(standard);
      expect(Buffer.from(f2.data!.slice(48))).toEqual(compactStandard);
    }
    await expect(historicalClaimInstruction(state(), { ...claim, authority: next.address }, "F1")).rejects.toThrow();
    expectOk(await send(binary ? f2 : f1, next));
    expect(claimed()).toBe(true);
    rejected(await send(binary ? f1 : f2, next), "unavailable claim");
  });

  it.each(["claim", "migration"])("serializes separately signed claim and migration when %s lands first", async (first) => {
    const { state, sign, send, target, old, next, seedClaim, claimed, position } = await setup("standard", 1);
    const claim = await seedClaim();
    const before = position();
    const packet = await historicalClaimInstruction(state(), claim, "F2");
    const [redeem, rotate] = await Promise.all([sign(packet, old), sign(migrateAuthority(state(), target), old, next)]);
    if (first === "claim") {
      expectOk(d.svm.sendTransaction(redeem));
      expectOk(d.svm.sendTransaction(rotate));
    } else {
      expectOk(d.svm.sendTransaction(rotate));
      rejected(d.svm.sendTransaction(redeem), "stale generation");
      expect(claimed()).toBe(false);
      expectOk(await send(await historicalClaimInstruction(state(), claim, "F2"), next));
    }
    rejected(await send(await historicalClaimInstruction(state(), claim, "F1"), next), "unavailable claim");
    expect(claimed()).toBe(true);
    expect(position()).toEqual(before);
  });

  it("preserves an already consumed historical record", async () => {
    const { state, target, old, next, seedClaim, send, claimed } = await setup();
    const claim = await seedClaim(false, true);
    expectOk(await send(migrateAuthority(state(), target), old, next));
    rejected(await send(await historicalClaimInstruction(state(), claim, "F2"), next), "unavailable claim");
    expect(claimed()).toBe(true);
  });

  it("rejects corrupted historical siblings and position substitution after rotation", async () => {
    const { state, old, next, send, target, seedClaim, claimed } = await setup();
    const other = await setup();
    const claim = await seedClaim();
    expectOk(await send(migrateAuthority(state(), target), old, next));
    const ix = await historicalClaimInstruction(state(), claim, "F2");
    const data = Uint8Array.from(ix.data!);
    data[data.length - 1] ^= 1;
    rejected(await send({ ...ix, data }, next), "invalid proof");
    expect(claimed()).toBe(false);
    const before = other.position();
    const debit = replace(debitInstruction(state(), 0n, 2n), 2, other.id.positionAddress);
    expect(await send(debit, next)).toBeInstanceOf(FailedTransactionMetadata);
    expect(other.position()).toEqual(before);
  });

  it("requires guardian consent at enrollment and blocks a second request during the delay", async () => {
    const { config, next, guardian, other, send } = await setup();
    const id = await createOwnership({ ...config, origin: next.address, policy: { profile: "protected", guardian: guardian.address, delaySlots: 4n } });
    const unsigned = replace(id.enroll(), 1, guardian.address, AccountRole.READONLY);
    expect(await send(unsigned, next)).toBeInstanceOf(FailedTransactionMetadata);
    expect(d.svm.getAccount(id.address).exists).toBe(false);
    expectOk(await send(id.enroll(), next, guardian));
    const read = () => id.read({ address: id.address, ...acct(d.svm, id.address), genesisHash: config.genesisHash, slot: d.svm.getClock().slot });
    const target = { destination: other.address, expiresAtSlot: 180n };
    expectOk(await send(requestMigration(read(), target), guardian));
    const forged = requestMigration({ ...read(), pending: null }, target);
    rejected(await send(forged, guardian), "migration pending");
    expect(read().sequence).toBe(1n);
  });

  it("rejects unenrolled recovery, re-enrollment and a forged protected request on a standard record", async () => {
    const { id, config, guardian, old, next, state, send, target } = await setup();
    const protectedId = await createOwnership({ ...config, policy: { profile: "protected", guardian: guardian.address, delaySlots: 1n } });
    expect(await send(protectedId.enroll(), old, guardian)).toBeInstanceOf(FailedTransactionMetadata);
    expect(() => requestMigration(state(), target)).toThrow();
    const forged = requestMigration({ ...state(), policy: { profile: "protected", guardian: guardian.address, delaySlots: 1n } }, target);
    rejected(await send(forged, guardian), "unauthorized request");
    expect(state().pending).toBeNull();
    expectOk(await send(migrateAuthority(state(), target), old, next));
    expect(await send(id.enroll(), old)).toBeInstanceOf(FailedTransactionMetadata);
    expect(state().authority).toBe(next.address);
  });

  it("requires the enrolled guardian, waits for the exact slot and checks destination control", async () => {
    const { old, guardian, next, other, state, target, warp, send, position } = await setup("protected");
    const before = position();
    const request = requestMigration(state(), target);
    rejected(await send(replace(request, 0, other.address), other), "unauthorized request");
    expectOk(await send(request, guardian));
    expect(state().pending).toMatchObject({ status: "delayed", readyAtSlot: 155n, destination: next.address });
    expect(() => activateMigration(state())).toThrow();
    warp(154n);
    const forged = activateMigration({ ...state(), pending: { ...state().pending!, status: "ready" } });
    rejected(await send(forged, next), "migration delay");
    warp(155n);
    const activate = activateMigration(state());
    rejected(await send(replace(activate, 0, other.address), other), "wrong destination");
    expect(await send(replace(activate, 0, next.address, AccountRole.READONLY), other)).toBeInstanceOf(FailedTransactionMetadata);
    expectOk(await send(activate, next));
    expect(state()).toMatchObject({ generation: 1n, authority: next.address, pending: null });
    rejected(await send(activate, next), "no migration");
    rejected(await send(replace(debitInstruction(state(), 0n, 1n), 0, old.address), old), "wrong authority");
    expect(position()).toEqual(before);
  });

  it("cancels protected changes without reviving an old request, acceptance or cancellation", async () => {
    const { old, next, guardian, other, state, send, target, warp } = await setup("protected", 1);
    const request = requestMigration(state(), target);
    expectOk(await send(request, guardian));
    const cancel = cancelMigration(state(), old.address);
    rejected(await send(replace(cancel, 0, other.address), other), "unauthorized cancellation");
    warp(155n);
    const acceptance = activateMigration(state());
    expectOk(await send(cancel, old));
    rejected(await send(request, guardian), "wrong sequence");
    expectOk(await send(requestMigration(state(), target), guardian));
    rejected(await send(acceptance, next), "wrong migration");
    rejected(await send(cancel, old), "wrong migration");
    expectOk(await send(cancelMigration(state(), guardian.address), guardian));
    expect(state()).toMatchObject({ authority: old.address, generation: 0n, sequence: 2n, pending: null });
  });

  it("supports immediate joint rotation but no unilateral protected bypass", async () => {
    const { old, next, guardian, other, state, send, target } = await setup("protected");
    const joint = migrateAuthority(state(), target);
    const unsigned = replace(joint, 1, guardian.address, AccountRole.READONLY);
    expect(await send(unsigned, old, next)).toBeInstanceOf(FailedTransactionMetadata);
    rejected(await send(replace(joint, 1, other.address), old, other, next), "wrong guardian");
    rejected(await send(migrateAuthority({ ...state(), policy: { profile: "standard" } }, target), old, next), "standard only");
    expectOk(await send(joint, old, guardian, next));
    expect(state().authority).toBe(next.address);
  });

  it("allows a fresh request after expiry without transferring on inactivity", async () => {
    const { state, guardian, next, old, send, target, warp } = await setup("protected");
    expectOk(await send(requestMigration(state(), target), guardian));
    warp(160n);
    const expired = activateMigration(state());
    warp(190n);
    expect(state().pending?.status).toBe("expired");
    rejected(await send(expired, next), "expired migration");
    expect(state().authority).toBe(old.address);
    expectOk(await send(requestMigration(state(), { ...target, expiresAtSlot: 220n }), guardian));
    expect(state().sequence).toBe(2n);
  });

  it("counts five independent reviews, rejects duplicates and starts the clock on the fifth", async () => {
    const { state, old, next, other, members, target, send, warp } = await setup("institutional", 1);
    const bypass = migrateAuthority({ ...state(), policy: { profile: "standard" } }, target);
    rejected(await send(bypass, old, next), "standard only");
    expectOk(await send(requestMigration(state(), target), old));
    const vote = (i: number) => send(reviewMigration(state(), members[i].address), members[i]);
    const first = reviewMigration(state(), members[0].address);
    rejected(await send(replace(first, 0, other.address), other), "not a reviewer");
    expectOk(await send(first, members[0]));
    rejected(await send(first, members[0]), "duplicate approval");
    for (let i = 1; i < 4; i++) expectOk(await vote(i));
    warp(160n);
    const early = activateMigration({ ...state(), pending: { ...state().pending!, status: "ready" } });
    rejected(await send(early, next), "approval threshold not met");
    expectOk(await vote(4));
    expect(state().pending).toMatchObject({ status: "delayed", readyAtSlot: 165n });
    warp(164n);
    rejected(await send(early, next), "migration delay");
    expectOk(await vote(5));
    warp(165n);
    expectOk(await send(activateMigration(state()), next));
    expect(state()).toMatchObject({ authority: next.address, generation: 1n, pending: null });
  });

  it("invalidates recorded and in-flight reviews on a cancelled institutional migration", async () => {
    const { old, other, members, send, state, target } = await setup("institutional");
    expectOk(await send(requestMigration(state(), target), old));
    const digest = migrationDigest(state());
    const review = reviewMigration(state(), members[0].address);
    expectOk(await send(review, members[0]));
    expectOk(await send(cancelMigration(state(), old.address), old));
    expectOk(await send(requestMigration(state(), { ...target, destination: other.address }), old));
    expect(migrationDigest(state())).not.toEqual(digest);
    rejected(await send(review, members[0]), "wrong migration");
    expect(state().pending?.reviewers).toEqual([]);
  });
});
