import {
  AccountRole,
  blockhash,
  compileTransaction,
  getAddressEncoder,
  getTransactionEncoder,
  lamports,
  signTransaction,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import { LiteSVM } from "litesvm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { compactProof } from "../../src/proofs/compact.js";
import { decodeCompleteProof, encodeCompactProof, encodeCompleteProof } from "../../src/proofs/encoding.js";
import { computeProofRoot, hashBinaryProofLeaf, hashF1Leaf } from "../../src/proofs/hashing.js";
import type { CompleteProof } from "../../src/proofs/types.js";
import { buildTransactionMessage } from "../../src/transactions.js";
import { acct, BN, customError, decodeAccount, deployFile, expectOk, fundedSigner, pda, type Deployed } from "../harness.js";
import { rootFor, standard } from "../proof-f1.js";
import { compactStandard, context, key, selectors } from "../proof-f2.js";

const text = decodeCompleteProof(standard);
const vectors: { metadata: string }[] = JSON.parse(readFileSync(new URL("../fixtures/transactions/proof-metadata.json", import.meta.url), "utf8")).vectors;
const binary = { ...text, metadata: Buffer.from(vectors[0].metadata, "hex") };
const treeId = Buffer.alloc(32, 7);
const bn = (n: bigint) => new BN(n.toString());
type Name = "claim" | "claim_compact" | "claim_binary" | "claim_compact_binary";
type Call = { name: Name; bytes: Uint8Array };
const f2: Call = { name: "claim_compact", bytes: compactStandard };
const f1: Call = { name: "claim", bytes: standard };

describe("on-chain F2 in LiteSVM", () => {
  let d: Deployed, authority: KeyPairSigner, sponsor: KeyPairSigner;
  let record: Address, evidence: Address;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/proof-f2.ts", import.meta.url)), { svm: new LiteSVM().withSigverify(true) });
    authority = await fundedSigner(d.svm);
    sponsor = await fundedSigner(d.svm);
    [record] = await pda(d.programId, ["f1", authority.address]);
    [evidence] = await pda(d.programId, ["market-evidence", record]);
    d.svm.warpToSlot(150n);
  });

  async function put(name: string, address: Address, fields: Record<string, unknown>, owner = d.programId) {
    const data = await d.coder.accounts.encode(name, fields);
    d.svm.setAccount({ address, data, programAddress: owner, executable: false, lamports: lamports(10000000n), space: BigInt(data.length) });
  }

  async function seed(
    proof: CompleteProof = text,
    opts: { claim?: Record<string, unknown>; registry?: Record<string, unknown>; at?: Address; owner?: Address; claimOwner?: Address; root?: Uint8Array } = {},
  ) {
    const isBinary = proof.metadata[0] === 255;
    const scope = { ...selectors, programAddress: d.programId, treeId, treeVersion: 1 as const };
    const leaf = isBinary ? hashBinaryProofLeaf(authority.address, proof, scope) : hashF1Leaf(authority.address, proof);
    const root = opts.root ?? computeProofRoot(leaf, proof.siblings);
    if (proof === text && !opts.root) expect(Buffer.from(root)).toEqual(rootFor(authority.address));
    await put(
      "ClaimRecord",
      record,
      {
        authority: { toBuffer: () => Buffer.from(getAddressEncoder().encode(authority.address)) },
        network: [...proof.network],
        market: [...proof.market],
        checkpoint: [...proof.checkpoint],
        root: [...root],
        depth: proof.siblings.length,
        tree_version: 1,
        claimed: false,
        ...opts.claim,
      },
      opts.claimOwner,
    );
    await put(
      "MarketEvidence",
      opts.at ?? evidence,
      {
        market_id: bn(selectors.marketId),
        checkpoint_sequence: bn(selectors.checkpointSequence),
        policy_version: selectors.policyVersion,
        tree_id: [...treeId],
        root: [...root],
        profile: isBinary ? 1 : 0,
        status: 1,
        valid_from_slot: bn(100n),
        valid_until_slot: bn(200n),
        ...opts.registry,
      },
      opts.owner,
    );
    const ctx = context();
    const expected = { ...ctx.expected, root, programAddress: d.programId, recordAddress: evidence };
    const snapshot = { ...ctx.records[0], address: evidence, owner: d.programId, root, depth: proof.siblings.length };
    const profile = isBinary ? "binary-v1" : "utf8";
    const packed = compactProof(proof, { ...ctx, expected, records: [snapshot] }, profile);
    return {
      full: { name: isBinary ? "claim_binary" : "claim", bytes: encodeCompleteProof(proof, profile) },
      compact: { name: isBinary ? "claim_compact_binary" : "claim_compact", bytes: encodeCompactProof(packed, profile) },
    } satisfies { full: Call; compact: Call };
  }

  async function send(
    calls: Call[],
    opts: { version?: 0 | 1; at?: Address; who?: KeyPairSigner; sponsored?: boolean; unsigned?: boolean; pad?: boolean } = {},
  ) {
    const who = opts.who ?? authority;
    const payer = opts.sponsored ? sponsor : who;
    const accounts = [
      { address: who.address, role: opts.unsigned ? AccountRole.READONLY : opts.sponsored ? AccountRole.READONLY_SIGNER : AccountRole.WRITABLE_SIGNER },
      { address: record, role: AccountRole.WRITABLE },
      { address: opts.at ?? evidence, role: AccountRole.READONLY },
    ];
    if (opts.pad) for (let i = 1; i <= 5; i++) accounts.push({ address: key(i), role: AccountRole.READONLY });
    const instructions = calls.map(({ name, bytes }) => ({
      programAddress: d.programId,
      accounts,
      data: Buffer.concat([Buffer.from(d.idl.instructions.find((i) => i.name === name)!.discriminator), bytes]),
    }));
    const common = { feePayer: payer.address, instructions };
    const lifetime = { blockhash: blockhash(d.svm.latestBlockhash()), lastValidBlockHeight: 500n };
    const message = buildTransactionMessage(
      opts.version === 0 ? common : { ...common, version: 1, computeUnitLimit: 400000, loadedAccountsDataSizeLimit: 8000000 },
      lifetime,
    );
    const signers = opts.sponsored && !opts.unsigned ? [payer.keyPair, who.keyPair] : [payer.keyPair];
    const tx = await signTransaction(signers, compileTransaction(message));
    if (opts.pad) expect(getTransactionEncoder().encode(tx).length).toBe(opts.version === 0 ? 1208 : 1218);
    const result = d.svm.sendTransaction(tx);
    d.svm.expireBlockhash();
    return result;
  }

  const claimed = () => decodeAccount<{ claimed: boolean }>(d, d.svm, "ClaimRecord", record).claimed;
  async function reject(calls: Call[], code: number, opts?: Parameters<typeof send>[1]) {
    const before = acct(d.svm, record).data.slice();
    const registry = acct(d.svm, opts?.at ?? evidence).data.slice();
    expect(customError(await send(calls, opts))).toBe(code);
    expect(acct(d.svm, record).data).toEqual(before);
    expect(acct(d.svm, opts?.at ?? evidence).data).toEqual(registry);
  }

  it.each([0, 1] as const)("consumes the exact frozen compact bytes with eight accounts on v%i", async (version) => {
    const pair = await seed();
    expect(Buffer.from(pair.compact.bytes)).toEqual(compactStandard);
    const snapshot = acct(d.svm, evidence).data.slice();
    const result = expectOk(await send([f2], { version, pad: true }));
    expect(result.computeUnitsConsumed()).toBeGreaterThan(0n);
    expect(claimed()).toBe(true);
    expect(acct(d.svm, evidence).data).toEqual(snapshot);
    await reject([f1], 6000);
    await reject([f2], 6000);
  });
  it.each([0, 1] as const)("executes standard binary metadata on v%i and blocks cross-format replay", async (version) => {
    const pair = await seed(binary);
    expectOk(await send([pair.compact], { version, pad: true }));
    expect(claimed()).toBe(true);
    await reject([pair.full], 6000);
  });
  it("keeps arbitrary binary payloads intact and accepts a separate fee payer", async () => {
    const pair = await seed({ ...binary, metadata: Buffer.from(vectors[1].metadata, "hex") });
    await reject([pair.compact], 3010, { sponsored: true, unsigned: true });
    expectOk(await send([pair.compact], { sponsored: true }));
    expect(claimed()).toBe(true);
  });
  it("blocks F1 to F2 replay and rolls back both orders of duplicate claims", async () => {
    for (const proof of [text, binary]) {
      const { full, compact } = await seed(proof);
      await reject([compact, full], 6000);
      await reject([full, compact], 6000);
      expect(claimed()).toBe(false);
      expectOk(await send([full]));
      await reject([compact], 6000);
    }
  });

  it.each([1, 9, 14, 23, 32, 64])("verifies %i binary siblings in their original order", async (depth) => {
    const proof = { ...binary, siblings: Array.from({ length: depth }, (_, i) => binary.siblings[i % 23]) };
    const { compact } = await seed(proof);
    expectOk(await send([compact]));
    expect(claimed()).toBe(true);
  });

  it("requires the signing beneficiary and both canonical, program-owned PDAs", async () => {
    await seed();
    await reject([f2], 2006, { who: sponsor });
    await seed(text, { claim: { authority: { toBuffer: () => Buffer.from(getAddressEncoder().encode(sponsor.address)) } } });
    await reject([f2], 2001);
    const [at] = await pda(d.programId, ["market-evidence", sponsor.address]);
    await seed(text, { at });
    await reject([f2], 2006, { at });
    await seed(text, { owner: sponsor.address });
    await reject([f2], 3007);
    await seed(text, { claimOwner: sponsor.address });
    await reject([f2], 3007);
  });

  it("rejects pending, revoked, stale or unrelated evidence in either envelope", async () => {
    const now = d.svm.getClock().slot;
    for (const [registry, code] of [
      [{ status: 0 }, 6001],
      [{ status: 2 }, 6001],
      [{ valid_from_slot: bn(now + 1n) }, 6002],
      [{ valid_until_slot: bn(now) }, 6002],
      [{ root: [...treeId] }, 6003],
      [{ profile: 1 }, 6004],
    ] as const) {
      await seed(text, { registry });
      await reject([f2], code);
      await reject([f1], code);
    }
    await seed(text, { registry: { valid_from_slot: bn(now), valid_until_slot: bn(now + 1n) } });
    expectOk(await send([f2]));
  });

  it("binds the reconstructed tags, policy, authority, program, tree and root", async () => {
    for (const field of ["network", "market", "checkpoint"]) {
      const { compact, full } = await seed(binary, { claim: { [field]: [...treeId] } });
      await reject([compact], 6015);
      await reject([full], 6012);
    }
    for (const [claim, code] of [
      [{ tree_version: 2 }, 6005],
      [{ depth: 22 }, 6006],
    ] as const) {
      const { compact } = await seed(binary, { claim });
      await reject([compact], code);
    }
    const wrongTree = await seed(binary, { registry: { tree_id: [...binary.market] } });
    await reject([wrongTree.compact], 6015);
    const scope = { ...selectors, programAddress: d.programId, treeId, treeVersion: 1 as const };
    for (const leaf of [
      hashBinaryProofLeaf(sponsor.address, binary, scope),
      hashBinaryProofLeaf(authority.address, binary, { ...scope, programAddress: sponsor.address }),
      hashBinaryProofLeaf(authority.address, binary, { ...scope, policyVersion: 0 }),
    ]) {
      const { compact } = await seed(binary, { root: computeProofRoot(leaf, binary.siblings) });
      await reject([compact], 6015);
    }
  });

  it("rejects modified selectors, metadata and path without burning the claim", async () => {
    for (const proof of [text, binary]) {
      const { compact } = await seed(proof);
      for (const [offset, code] of [
        [0, 6009],
        [8, 6010],
        [16, 6011],
        [32, 6015],
        [60, 6015],
        [795, 6015],
      ]) {
        const bytes = Buffer.from(compact.bytes);
        bytes[offset] ^= 1;
        await reject([{ ...compact, bytes }], code);
      }
      expectOk(await send([compact]));
    }
  });

  it("rejects profile confusion and malformed binary headers", async () => {
    const { compact } = await seed(binary);
    await reject([f2], 6004);
    await reject([{ ...compact, name: "claim_compact" }], 102);
    for (const offset of [24, 25, 26, 27, 28, 31]) {
      const bytes = Buffer.from(compact.bytes);
      bytes[offset] ^= 1;
      await reject([{ ...compact, bytes }], offset < 28 ? 6013 : 6014);
    }
    const extended = await seed({ ...binary, metadata: Buffer.from(vectors[1].metadata, "hex") });
    const bytes = Buffer.from(extended.compact.bytes);
    bytes[61] ^= 1;
    await reject([{ ...extended.compact, bytes }], 6015);
  });

  it("requires exact framing and bounded metadata and depth", async () => {
    for (const proof of [text, binary]) {
      const { compact } = await seed(proof);
      const data = Buffer.from(compact.bytes);
      const short = Buffer.concat([data.subarray(0, 55), data.subarray(56)]);
      short.writeUInt32LE(31, 20);
      const many = Buffer.concat([data, Buffer.alloc(42 * 32)]);
      many.writeUInt32LE(65, 56);
      const empty = Buffer.from(data.subarray(0, 60));
      empty.writeUInt32LE(0, 56);
      for (const [bytes, code] of [
        [data.subarray(0, 23), 102],
        [data.subarray(0, -1), 102],
        [short, 6007],
        [many, 6006],
        [empty, 6006],
        [Buffer.concat([data, Buffer.of(0)]), 6008],
      ] as const)
        await reject([{ ...compact, bytes }], code);
      for (const offset of [20, 56]) {
        const bytes = Buffer.from(data);
        bytes.writeUInt32LE(0xffffffff, offset);
        await reject([{ ...compact, bytes }], 102);
      }
    }
  });
});
