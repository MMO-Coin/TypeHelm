import { blockhash, compileTransaction, getAddressEncoder, getTransactionEncoder, lamports, signTransaction, type Address } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { decodeCompleteProof } from "../../src/proofs/encoding.js";
import { encodeBinaryMetadata } from "../../src/proofs/metadata.js";
import { planProofExecution } from "../../src/proofs/planner.js";
import { buildTransactionMessage } from "../../src/transactions.js";
import { BN, decodeAccount, deployFile, expectOk, fundedSigner, pda, type Deployed } from "../harness.js";
import { standard } from "../proof-f1.js";
import { planningInput } from "../proof-planning.js";

describe("automatic proof selection against the compiled verifier", () => {
  let d: Deployed;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/proof-f2.ts", import.meta.url)), { svm: new LiteSVM().withSigverify(true) });
    d.svm.warpToSlot(150n);
  });

  async function put(name: string, address: Address, fields: Record<string, unknown>) {
    const data = await d.coder.accounts.encode(name, fields);
    d.svm.setAccount({ address, data, programAddress: d.programId, executable: false, lamports: lamports(10000000n), space: BigInt(data.length) });
  }

  it.each([
    ["utf8", 0, 0, "F1", false],
    ["utf8", 5, 0, "F2", false],
    ["binary-v1", 5, 1, "F1", true],
    ["binary-v1", 5, 1, "F2", true],
  ] as const)("executes %s with %i extra accounts on v%i via %s", async (profile, extra, version, format, sponsored) => {
    const authority = await fundedSigner(d.svm);
    const payer = sponsored ? await fundedSigner(d.svm) : authority;
    const standardProof = decodeCompleteProof(standard);
    const metadata =
      profile === "utf8"
        ? standardProof.metadata
        : encodeBinaryMetadata({ version: 1, sourceId: 1n, observationSequence: 70n, observedSlot: 140n, payload: Buffer.of(0, 255) });
    const input = await planningInput(extra, profile, { ...standardProof, metadata }, authority.address, d.programId);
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
    await put("MarketEvidence", snapshot.address, {
      market_id: bn(snapshot.marketId),
      checkpoint_sequence: bn(snapshot.checkpointSequence),
      policy_version: snapshot.policyVersion,
      tree_id: [...snapshot.treeId],
      root: [...snapshot.root],
      profile: profile === "utf8" ? 0 : 1,
      status: 1,
      valid_from_slot: bn(snapshot.validFromSlot),
      valid_until_slot: bn(snapshot.validUntilSlot),
    });
    const signers = sponsored ? [payer, authority] : [authority];
    const plan = await planProofExecution({
      ...input,
      mode: "fixed",
      feePayer: payer.address,
      localSigners: signers.map((s) => s.address),
      maxWireBytes: sponsored && format === "F2" ? 1350 : undefined,
    });
    expect(plan.selected).toMatchObject({ version, format });
    const { request, size } = plan.selected!;
    const message = buildTransactionMessage(request, { blockhash: blockhash(d.svm.latestBlockhash()), lastValidBlockHeight: 500n });
    const tx = await signTransaction(
      signers.map((s) => s.keyPair),
      compileTransaction(message),
    );
    expect(getTransactionEncoder().encode(tx).length).toBe(size.wireBytes);
    expectOk(d.svm.sendTransaction(tx));
    expect(decodeAccount<{ claimed: boolean }>(d, d.svm, "ClaimRecord", record).claimed).toBe(true);
  });
});
