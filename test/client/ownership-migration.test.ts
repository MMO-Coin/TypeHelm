import { AccountRole, getAddressEncoder, type Address } from "@solana/kit";
import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { createOwnership, debitInstruction, historicalClaimInstruction, type OwnershipPolicy } from "../../src/authorization/ownership.js";
import { migrateAuthority, activateMigration, migrationDigest } from "../../src/authorization/migration.js";
import { requestMigration, cancelMigration, reviewMigration } from "../../src/authorization/recovery.js";
import { deriveExecutionId } from "../../src/execution/identity.js";
import { decodeCompactProof, decodeCompleteProof } from "../../src/proofs/encoding.js";
import { estimateTransactionSize } from "../../src/transactions/size.js";
import { standard } from "../proof-f1.js";
import { context, key, compactStandard } from "../proof-f2.js";

const base = { origin: key(1), programAddress: key(100), genesisHash: key(21), policyVersion: 5n };
const target = { destination: key(2), expiresAtSlot: 180n };
const guarded = { profile: "protected", guardian: key(3), delaySlots: 10n } as const;
const board = { profile: "institutional", members: Array.from({ length: 9 }, (_, i) => key(4 + i)), delaySlots: 5n } as const;
const pubkey = (address: Address) => Buffer.from(getAddressEncoder().encode(address));
const le = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};
const list = (keys: readonly Address[]) => Buffer.concat([Buffer.of(keys.length, 0, 0, 0), ...keys.map(pubkey), Buffer.alloc(32 * (9 - keys.length))]);

// Independent serialized account fixture, including the fixed 9-member vectors.
async function fixture(policy: OwnershipPolicy = { profile: "standard" }, pending?: { votes: Address[]; ready: bigint }) {
  const config = { ...base, policy };
  const id = await createOwnership(config);
  const members = policy.profile === "institutional" ? policy.members : [];
  const data = Buffer.concat([
    createHash("sha256").update("account:Ownership").digest().subarray(0, 8),
    pubkey(base.origin),
    pubkey(base.origin),
    Buffer.from(id.binding, "hex"),
    le(0n),
    Buffer.of(policy.profile === "standard" ? 0 : policy.profile === "protected" ? 1 : 2),
    le(base.policyVersion),
    pubkey(policy.profile === "protected" ? policy.guardian : base.origin),
    le(policy.profile === "standard" ? 0n : policy.delaySlots),
    list(members),
    le(pending ? 1n : 0n),
    Buffer.of(pending ? 1 : 0),
    pubkey(pending ? target.destination : base.origin),
    le(pending ? target.expiresAtSlot : 0n),
    le(pending?.ready ?? 0n),
    list(pending?.votes ?? []),
  ]);
  const snapshot = { address: id.address, programAddress: base.programAddress, slot: 150n, genesisHash: base.genesisHash, data };
  return { config, id, snapshot, state: () => id.read(snapshot) };
}

describe("stable ownership client", () => {
  it("retains the original PDA across policy changes but changes the authorization binding", async () => {
    const { id, config } = await fixture();
    for (const change of [{ policyVersion: 6n }, { policy: guarded }, { policy: board }, { genesisHash: key(40) }]) {
      const other = await createOwnership({ ...config, ...change });
      expect(other.address).toBe(id.address);
      expect(other.binding).not.toBe(id.binding);
    }
    for (const change of [{ origin: key(50) }, { programAddress: key(28) }]) {
      const other = await createOwnership({ ...config, ...change });
      expect(other.address).not.toBe(id.address);
      expect(other.claimAddress).not.toBe(id.claimAddress);
    }
  });

  it("rejects malformed enrollment and non-independent members", async () => {
    for (const policy of [
      { ...guarded, guardian: base.origin },
      { ...guarded, delaySlots: 0n },
      { ...board, delaySlots: -1n },
      { ...board, members: board.members.slice(0, 5) },
      { ...board, members: [base.origin, ...board.members.slice(1)] },
      { ...board, members: Array(9).fill(key(6)) },
      { profile: "unknown" },
    ]) {
      await expect(createOwnership({ ...base, policy: policy as OwnershipPolicy })).rejects.toMatchObject({ code: "INVALID_OWNERSHIP_POLICY" });
    }
  });

  it("checks the owner, cluster, address, discriminator, policy and complete account layout", async () => {
    const { id, snapshot, state } = await fixture(guarded);
    expect(state().authority).toBe(base.origin);
    for (const bad of [{ address: key(31) }, { programAddress: key(32) }, { genesisHash: key(33) }, { slot: -1n }, { data: snapshot.data.subarray(1) }]) {
      expect(() => id.read({ ...snapshot, ...bad })).toThrow("INVALID_OWNERSHIP_RECORD");
    }
    for (const index of [0, 8, 40, 72, 112, 113, 121, 153, 161]) {
      const data = Buffer.from(snapshot.data);
      data[index] ^= 1;
      expect(() => id.read({ ...snapshot, data })).toThrow();
    }
  });

  it("pins current generation and both required signers, including the protected co-signer", async () => {
    const standardState = (await fixture()).state();
    const protectedState = (await fixture(guarded)).state();
    const direct = migrateAuthority(standardState, target);
    expect(direct.accounts?.map((a) => a.role)).toEqual([AccountRole.READONLY_SIGNER, AccountRole.READONLY_SIGNER, AccountRole.WRITABLE]);
    expect(migrateAuthority(protectedState, target).accounts?.map((a) => a.address)).toEqual([
      base.origin,
      guarded.guardian,
      target.destination,
      protectedState.address,
    ]);
    expect(() => requestMigration(standardState, target)).toThrow("UNAUTHORIZED_MIGRATION");
    for (const attempt of [
      { ...target, destination: base.origin },
      { ...target, destination: guarded.guardian },
      { ...target, expiresAtSlot: 150n },
      { ...target, expiresAtSlot: 1n << 64n },
    ])
      expect(() => migrateAuthority(protectedState, attempt)).toThrow();
    expect(() => requestMigration(protectedState, { ...target, expiresAtSlot: 160n })).toThrow();
    expect(() => debitInstruction(standardState, 0n, 0n)).toThrow();
  });

  it("binds approvals to one request and exposes no premature activation", async () => {
    const { state } = await fixture(board, { votes: board.members.slice(0, 4), ready: 0n });
    const s = state();
    expect(s.pending?.status).toBe("review");
    expect(() => migrateAuthority(s, target)).toThrow("MIGRATION_PENDING");
    expect(() => activateMigration(s)).toThrow();
    expect(() => requestMigration(s, target)).toThrow();
    expect(() => reviewMigration(s, board.members[0])).toThrow();
    expect(() => reviewMigration(s, key(15))).toThrow();
    expect(() => cancelMigration(s, key(15))).toThrow();
    const digest = migrationDigest(s);
    expect(reviewMigration(s, board.members[4]).data!.slice(8)).toEqual(digest);
    for (const variant of [
      { sequence: 2n },
      { generation: 1n },
      { pending: { ...s.pending!, destination: key(17) } },
      { pending: { ...s.pending!, expiresAtSlot: 181n } },
    ])
      expect(migrationDigest({ ...s, ...variant })).not.toEqual(digest);
  });

  it("rejects a fake quorum, invalid review clocks and duplicate votes", async () => {
    for (const pending of [
      { votes: [key(17)], ready: 0n },
      { votes: [board.members[0], board.members[0]], ready: 0n },
      { votes: board.members.slice(0, 4), ready: 150n },
      { votes: board.members.slice(0, 5), ready: 0n },
      { votes: board.members.slice(0, 5), ready: 156n },
    ]) {
      const { state } = await fixture(board, pending);
      expect(state).toThrow();
    }
    const { state } = await fixture(board, { votes: board.members.slice(0, 5), ready: 150n });
    expect(activateMigration(state()).accounts![0].address).toEqual(target.destination);
  });

  it("validates the original wallet and preserves both frozen proof payloads", async () => {
    const { id, state } = await fixture();
    const s = { ...state(), generation: 1n, authority: key(2) };
    const ctx = context();
    const claim = {
      verifier: "evidence",
      profile: "utf8",
      programAddress: base.programAddress,
      authority: base.origin,
      claimed: false,
      proof: decodeCompleteProof(standard),
      context: { ...ctx, expected: { ...ctx.expected, recordAddress: id.evidenceAddress }, records: [{ ...ctx.records[0], address: id.evidenceAddress }] },
    } as const;
    const full = await historicalClaimInstruction(s, claim, "F1");
    const compact = await historicalClaimInstruction(s, { ...claim, inputFormat: "F2", proof: decodeCompactProof(compactStandard) }, "F2");
    expect(Buffer.from(full.data!.slice(48))).toEqual(standard);
    expect(Buffer.from(compact.data!.slice(48))).toEqual(compactStandard);
    for (const ix of [full, compact]) {
      expect(ix.accounts?.map((a) => a.address)).toEqual([s.authority, id.address, id.claimAddress, id.evidenceAddress]);
      expect(estimateTransactionSize({ version: 0, feePayer: s.authority, instructions: [ix] }).fits).toBe(true);
    }
    await expect(historicalClaimInstruction(s, { ...claim, authority: s.authority }, "F2")).rejects.toThrow("INVALID_ENTITLEMENT");
    await expect(historicalClaimInstruction({ ...s, slot: 151n }, claim, "F1")).rejects.toThrow("INVALID_ENTITLEMENT");
  });

  it("distinguishes old and new intents after rotating back to the same address", async () => {
    const { state } = await fixture();
    const s = state();
    const identity = (generation: bigint) =>
      deriveExecutionId({
        kind: "transaction",
        programAddress: s.programAddress,
        genesisHash: s.genesisHash,
        authority: s.authority,
        beneficiary: s.address,
        feePayer: key(5),
        authorityGeneration: generation,
        operationId: "debit-8",
        instructions: [debitInstruction({ ...s, generation }, 8n, 10n)],
        policy: {
          version: 1,
          maxPriorityFeeLamports: 0n,
          maxTotalFeeLamports: 20000n,
          maxRentLamports: 0n,
          maxTipLamports: 0n,
          maxTransactions: 1,
          maxAttempts: 1,
        },
      });
    expect(await identity(2n)).not.toBe(await identity(0n));
  });
});
