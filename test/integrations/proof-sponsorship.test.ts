import {
  blockhash,
  compileTransaction,
  getAddressEncoder,
  getTransactionEncoder,
  lamports,
  signTransaction,
  type Address,
  type Base64EncodedWireTransaction,
  type Signature,
} from "@solana/kit";
import { LiteSVM } from "litesvm";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { CHECKPOINT_SPACE } from "../../src/proofs/checkpoint.js";
import { readProofTransaction } from "../../src/proofs/history.js";
import { verificationSpace } from "../../src/proofs/incremental.js";
import { planCheckpointPublication } from "../../src/proofs/planner.js";
import { planSponsoredProofExecution, type SponsoredProofState } from "../../src/proofs/sponsorship.js";
import { PROOF_BUFFER_SPACE } from "../../src/proofs/temporary.js";
import { svmConnection } from "../../src/tools/svmrpc.js";
import {
  buildTransactionMessage,
  decodeTransaction,
  signPreparedTransaction,
  submitAndConfirmTransaction,
  type TransactionPreparationRpc,
  type TransactionReadRpc,
} from "../../src/transactions.js";
import { BN, acct, decodeAccount, deployFile, expectOk, fundedSigner, pda, type Deployed } from "../harness.js";
import { checkpointPair, observationOnly, type CheckpointInput } from "../proof-checkpoint.js";
import { genesis } from "../proof-planning.js";

describe("sponsored proof submission and signed history in LiteSVM", () => {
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

  // LiteSVM executes and records the actual packets. Supply the missing RPC
  // feature, loaded-data estimate and two-signature fee for this local harness.
  function provider() {
    const { rpc } = svmConnection(d.svm);
    const slot = d.svm.getClock().slot;
    const reply = (value: unknown) => ({ send: async () => value });
    const response = (value: unknown) => reply({ context: { slot }, value });
    return {
      getGenesisHash: () => reply(genesis),
      getAccountInfo: () => response({ owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] }),
      getLatestBlockhash: () => response({ blockhash: blockhash(d.svm.latestBlockhash()), lastValidBlockHeight: 500n }),
      getBlockHeight: () => reply(300n),
      simulateTransaction: (wire: Base64EncodedWireTransaction) => ({
        send: async () => {
          const { value } = await rpc.simulateTransaction(wire, { encoding: "base64", sigVerify: false }).send();
          return { context: { slot }, value: { ...value, fee: 10000n, loadedAccountsDataSize: 2000000 } };
        },
      }),
      sendTransaction: rpc.sendTransaction,
      getSignatureStatuses: (ids: Signature[]) => ({
        send: async () => {
          const { value } = await rpc.getSignatureStatuses(ids).send();
          return { context: { slot }, value: value.map((s) => s && { ...s, slot }) };
        },
      }),
      getTransaction: (id: Signature) => ({
        send: async () => {
          const tx = await rpc.getTransaction(id, { encoding: "base64", maxSupportedTransactionVersion: 1 }).send();
          return tx && { ...tx, slot };
        },
      }),
    } as unknown as TransactionPreparationRpc & TransactionReadRpc;
  }

  it.each([
    [0, "direct"],
    [1, "direct"],
    [0, "checkpoint"],
    [1, "checkpoint"],
    [0, "temporary"],
    [1, "incremental"],
  ] as const)("executes v%i %s as authority with a separate sponsor", async (version, route) => {
    const sponsor = await fundedSigner(d.svm),
      authority = await fundedSigner(d.svm),
      publisher = await fundedSigner(d.svm);
    const [a, b] = await checkpointPair(version === 1 ? "binary-v1" : "utf8", publisher.address, authority.address, d.programId);
    const claimed = await seed(b);
    const funding = (space: number) => {
      const rentLamports = d.svm.minimumBalanceForRentExemption(BigInt(space));
      return { programAddress: d.programId, rentLamports, maxRentLamports: rentLamports, nonce: 42n, expiresAtSlot: 190n, maxTransactions: 20 };
    };
    let checkpoint;
    if (route === "checkpoint") {
      await seed(a);
      const pub = (await planCheckpointPublication({ ...a, mode: "fixed" }, funding(CHECKPOINT_SPACE))).selected!;
      const tx = compileTransaction(buildTransactionMessage(pub.request, { blockhash: blockhash(d.svm.latestBlockhash()), lastValidBlockHeight: 500n }));
      expectOk(d.svm.sendTransaction(await signTransaction([publisher.keyPair], tx)));
      d.svm.expireBlockhash();
      checkpoint = { address: pub.cache, ...acct(d.svm, pub.cache), slot: 150n, executable: false };
    }
    const options = {
      sponsor: sponsor.address,
      authority: authority.address,
      programAddress: d.programId,
      expectedGenesisHash: genesis,
      maxPriorityFeeLamports: 0n,
      maxTotalFeeLamports: 200000n,
      checkpoint,
      temporary: route === "temporary" ? funding(PROOF_BUFFER_SPACE) : undefined,
      incremental: route === "incremental" ? { ...funding(verificationSpace(b.claim.proof.metadata.length)), maxSiblingsPerStep: 8 } : undefined,
      maxSiblingsPerInstruction: route === "incremental" ? 8 : undefined,
    };
    const result = await planSponsoredProofExecution(
      {
        ...(checkpoint ? observationOnly(b) : b),
        version,
        feePayer: sponsor.address,
        localSigners: [authority.address, sponsor.address],
        maxWireBytes: route === "temporary" ? 900 : undefined,
        v0: { ...b.v0, baseFeeLamports: 10000n },
        v1: { ...b.v1, baseFeeLamports: 10000n },
      },
      options,
    );
    if (result.status !== "planned") throw new Error("Expected sponsored plan");
    const { selected } = result;
    expect(selected.route).toBe(route);
    const session = selected.route === "temporary" ? selected.plan.buffer : selected.route === "incremental" ? selected.plan.progress : null;
    const rpc = provider();
    const rpcEvidence = { rpc, genesisHash: genesis, version, operations: { submit: true, confirm: true } };
    const before = acct(d.svm, sponsor.address).lamports;
    const balance = acct(d.svm, authority.address).lamports;
    let state: SponsoredProofState | undefined;
    let firstState: SponsoredProofState | undefined;
    for (let i = 0; i < selected.transactionCount; i++) {
      expect(claimed()).toBe(false);
      const prepared = await result.prepareNext(rpc, state);
      if (state) {
        expect(await result.prepareNext(rpc, state)).toBe(prepared);
        await expect(result.prepareNext(rpc)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
        if (firstState) await expect(result.prepareNext(rpc, firstState)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
        firstState ??= state;
      }
      const signed = await signPreparedTransaction(prepared, [sponsor, authority]);
      const { signature, slot } = await submitAndConfirmTransaction(prepared, signed, { rpcEvidence, confirmationTimeoutMs: 2000 });
      const final = i === selected.transactionCount - 1;
      const archive = {
        signature,
        genesisHash: genesis,
        instructionIndex: decodeTransaction(getTransactionEncoder().encode(signed)).instructions.findIndex((ix) => ix.programAddress === d.programId),
        context: b.claim.context,
        profile: b.claim.profile,
        checkpoint,
      };
      const options = { programAddress: d.programId, expectedGenesisHash: genesis, verifier: "evidence" as const };
      const history = await readProofTransaction(rpc, signature, { ...options, archives: final && !session ? [archive] : [] });
      expect(history?.status).toBe("succeeded");
      if (!final && session) {
        expect(history?.claims).toHaveLength(0);
        state = { address: session, ...acct(d.svm, session), slot };
      } else {
        expect(history?.claims).toMatchObject([
          { route, authority: authority.address, sponsor: sponsor.address, reconstruction: session ? "unresolved" : "verified" },
        ]);
        if (session) expect(history?.claims[0]).toMatchObject({ session, funder: sponsor.address });
        if (checkpoint) {
          expect(history?.claims[0].checkpoint).toBe(checkpoint.address);
          expect((await readProofTransaction(rpc, signature, options))?.claims[0].reconstruction).toBe("unresolved");
          const stale = { ...archive, checkpoint: { ...checkpoint, slot: slot + 1n } };
          await expect(readProofTransaction(rpc, signature, { ...options, archives: [stale] })).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
        }
      }
    }
    expect(claimed()).toBe(true);
    expect(acct(d.svm, authority.address).lamports).toBe(balance);
    expect(before - acct(d.svm, sponsor.address).lamports).toBe(selected.totalFeeLamports);
    if (session) expect(d.svm.getAccount(session).exists).toBe(false);
  });
});
