import {
  AccountRole,
  blockhash,
  compileTransaction,
  getAddressDecoder,
  getAddressEncoder,
  getTransactionEncoder,
  lamports,
  signTransaction,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import { LiteSVM } from "litesvm";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { buildTransactionMessage } from "../../src/transactions.js";
import { acct, customError, decodeAccount, deployFile, expectOk, fundedSigner, pda, type Deployed } from "../harness.js";
import { fixture, parseProof, rootFor, standard } from "../proof-f1.js";

const { network, market, checkpoint } = parseProof(standard);
const keyBytes = (address: Address) => Buffer.from(getAddressEncoder().encode(address));

describe("F1 claim fixture in LiteSVM", () => {
  let d: Deployed;
  let authority: KeyPairSigner;
  let record: Address;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/proof-f1.ts", import.meta.url)), { svm: new LiteSVM().withSigverify(true) });
    authority = await fundedSigner(d.svm);
    [record] = await pda(d.programId, ["f1", authority.address]);
  });

  async function seed(overrides: Record<string, unknown> = {}, at = record, owner = d.programId) {
    const data = await d.coder.accounts.encode("ClaimRecord", {
      authority: { toBuffer: () => keyBytes(authority.address) },
      network: [...network],
      market: [...market],
      checkpoint: [...checkpoint],
      root: [...rootFor(authority.address)],
      depth: 23,
      tree_version: 1,
      claimed: false,
      ...overrides,
    });
    d.svm.setAccount({ address: at, data, executable: false, programAddress: owner, lamports: lamports(10000000n), space: BigInt(data.length) });
  }
  async function claim(bytes = standard, signer = authority, at = record, version: 0 | 1 = 1, duplicate = false) {
    const accounts = [
      { address: signer.address, role: AccountRole.WRITABLE_SIGNER },
      { address: at, role: AccountRole.WRITABLE },
    ];
    // Six distinct readonly references model the eight-account transaction budget.
    if (version === 1)
      for (let i = 1; i <= 6; i++) accounts.push({ address: getAddressDecoder().decode(new Uint8Array(32).fill(i)), role: AccountRole.READONLY });
    const instructions = [{ programAddress: d.programId, accounts, data: Buffer.concat([Buffer.from(fixture.discriminator), bytes]) }];
    if (duplicate) instructions.push(instructions[0]);
    const common = { feePayer: signer.address, instructions };
    const lifetime = { blockhash: blockhash(d.svm.latestBlockhash()), lastValidBlockHeight: 100n };
    const message = buildTransactionMessage(
      version === 1 ? { ...common, version, computeUnitLimit: 400000, loadedAccountsDataSizeLimit: 8000000 } : common,
      lifetime,
    );
    const tx = await signTransaction([signer.keyPair], compileTransaction(message));
    if (bytes.length === 872 && !duplicate) expect(getTransactionEncoder().encode(tx).length).toBe(version === 1 ? 1294 : 1086);
    const result = d.svm.sendTransaction(tx);
    d.svm.expireBlockhash();
    return result;
  }
  it("claims once in a single eight-account v1 transaction", async () => {
    await seed();
    const result = expectOk(await claim());
    expect(result.computeUnitsConsumed()).toBeGreaterThan(0n);
    expect(decodeAccount<{ claimed: boolean }>(d, d.svm, "ClaimRecord", record).claimed).toBe(true);
    const saved = acct(d.svm, record).data.slice();
    expect(customError(await claim())).toBe(6000);
    expect(acct(d.svm, record).data).toEqual(saved);
  });
  it("rolls back the first write when a second claim in the same v1 transaction fails", async () => {
    await seed();
    const before = acct(d.svm, record).data.slice();
    expect(customError(await claim(standard, authority, record, 1, true))).toBe(6000);
    expect(acct(d.svm, record).data).toEqual(before);
  });
  it("also executes the same proof with two accounts on v0", async () => {
    await seed();
    expectOk(await claim(standard, authority, record, 0));
    expect(decodeAccount<{ claimed: boolean }>(d, d.svm, "ClaimRecord", record).claimed).toBe(true);
  });
  it.each([
    ["network", 0, 6001],
    ["market", 32, 6002],
    ["checkpoint", 64, 6003],
    ["metadata", 100, 6008],
    ["sibling", 136, 6008],
  ] as const)("rejects a modified %s", async (_, offset, code) => {
    await seed();
    const bytes = Buffer.from(standard);
    bytes[offset] ^= 1;
    const before = acct(d.svm, record).data.slice();
    expect(customError(await claim(bytes))).toBe(code);
    expect(acct(d.svm, record).data).toEqual(before);
  });
  it("refuses mismatched roots, tree versions, depths and leaf construction", async () => {
    for (const [override, code] of [
      [{ root: [...network] }, 6008],
      [{ depth: 22 }, 6005],
      [{ tree_version: 2 }, 6004],
      [{ root: [...rootFor(authority.address, false)] }, 6008],
    ] as const) {
      await seed(override);
      const before = acct(d.svm, record).data.slice();
      expect(customError(await claim())).toBe(code);
      expect(acct(d.svm, record).data).toEqual(before);
    }
  });
  it("rejects malformed counts, truncation and trailing bytes", async () => {
    await seed();
    const before = acct(d.svm, record).data.slice();
    const badCount = Buffer.from(standard);
    badCount.writeUInt32LE(65, 132);
    const shortMetadata = Buffer.concat([standard.subarray(0, 131), standard.subarray(132)]);
    shortMetadata.writeUInt32LE(31, 96);
    const tooDeep = Buffer.concat([badCount, Buffer.alloc(42 * 32)]);
    for (const [bytes, code] of [
      [standard.subarray(0, 105), 102],
      [standard.subarray(0, -1), 102],
      [badCount, 102],
      [shortMetadata, 6006],
      [tooDeep, 6005],
      [Buffer.concat([standard, Buffer.of(0)]), 6007],
    ] as const) {
      expect(customError(await claim(bytes))).toBe(code);
      expect(acct(d.svm, record).data).toEqual(before);
    }
  });
  it("rejects a different signer, a substituted record PDA and a foreign owner", async () => {
    const other = await fundedSigner(d.svm);
    const [substitute] = await pda(d.programId, ["f1", other.address]);
    await seed();
    await seed({}, substitute);
    expect(customError(await claim(standard, other, substitute))).toBe(2001);
    expect(customError(await claim(standard, authority, substitute))).toBe(2006);
    await seed({}, record, other.address);
    expect(customError(await claim())).toBe(3007);
  });
});
