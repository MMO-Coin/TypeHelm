import {
  blockhash,
  compileTransaction,
  getAddressEncoder,
  lamports,
  signTransaction,
  type Address,
  type Base64EncodedWireTransaction,
  type Signature,
} from "@solana/kit";
import { LiteSVM } from "litesvm";
import { fileURLToPath } from "node:url";
import { beforeAll, expect } from "vitest";
import type { ProofCoordinatorOptions, ProofReview } from "../src/execution/coordinator.js";
import { createExecutionJournal } from "../src/execution/journal.js";
import { createMemoryStorage } from "../src/execution/memory.js";
import { CHECKPOINT_SPACE } from "../src/proofs/checkpoint.js";
import { verificationSpace } from "../src/proofs/incremental.js";
import { planCheckpointPublication } from "../src/proofs/planner.js";
import { PROOF_BUFFER_SPACE } from "../src/proofs/temporary.js";
import { svmConnection } from "../src/tools/svmrpc.js";
import { buildTransactionMessage } from "../src/transactions.js";
import { BN, acct, decodeAccount, deployFile, expectOk, fundedSigner, pda, type Deployed } from "./harness.js";
import { checkpointPair, observationOnly, type CheckpointInput } from "./proof-checkpoint.js";
import { genesis } from "./proof-planning.js";

import { decodeTransaction } from "../src/transactions/decode.js";
import { BUDGET } from "../src/batch-layout.js";

function simulationBid(wire: Base64EncodedWireTransaction) {
  const tx = decodeTransaction(wire);
  if (tx.version === 1) return tx.transactionConfig?.priorityFeeLamports ?? 0n;
  const budget = tx.instructions.filter((i) => i.programAddress === BUDGET);
  const price = budget.find((i) => i.data?.[0] === 3)?.data;
  if (!price) return 0n;
  const limit = budget.find((i) => i.data?.[0] === 2)!.data!;
  return (BigInt(Buffer.from(limit).readUInt32LE(1)) * Buffer.from(price).readBigUInt64LE(1) + 999999n) / 1000000n;
}

export function proofExecutionHarness() {
  let d: Deployed;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("./fixtures/proof-temporary.ts", import.meta.url)), { svm: new LiteSVM().withSigverify(true) });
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

  function provider(fee: bigint) {
    const { rpc } = svmConnection(d.svm);
    const charges = new Map<Signature, { fee: bigint; preBalances: bigint[]; postBalances: bigint[] }>();
    const slots = new Map<Signature, bigint>();
    const slot = () => d.svm.getClock().slot;
    const reply = (value: unknown) => ({ send: async () => value });
    const response = (value: unknown) => reply({ context: { slot: slot() }, value });
    return {
      getRecentPrioritizationFees: () => reply(Array.from({ length: 5 }, (_, i) => ({ slot: slot() - BigInt(i), prioritizationFee: 100000n }))),
      getGenesisHash: () => reply(genesis),
      getAccountInfo: () => response({ owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] }),
      getLatestBlockhash: () => response({ blockhash: blockhash(d.svm.latestBlockhash()), lastValidBlockHeight: 500n }),
      getBlockHeight: () => reply(300n),
      simulateTransaction: (wire: Base64EncodedWireTransaction) => ({
        send: async () => {
          const { value } = await rpc.simulateTransaction(wire, { encoding: "base64", sigVerify: false }).send();
          return { context: { slot: slot() }, value: { ...value, fee: fee + simulationBid(wire), loadedAccountsDataSize: 2000000 } };
        },
      }),
      getMultipleAccounts: (ids: Address[]) =>
        response(
          ids.map((id) => {
            const account = d.svm.getAccount(id);
            return account.exists
              ? {
                  owner: account.programAddress,
                  executable: account.executable,
                  lamports: account.lamports,
                  data: [Buffer.from(account.data).toString("base64"), "base64"],
                }
              : null;
          }),
        ),
      sendTransaction: (wire: Base64EncodedWireTransaction) => ({
        send: async () => {
          const { accountKeys } = decodeTransaction(wire);
          const balances = () =>
            accountKeys.map((address) => {
              const account = d.svm.getAccount(address);
              return account.exists ? BigInt(account.lamports) : 0n;
            });
          const preBalances = balances();
          const id = await rpc.sendTransaction(wire, { encoding: "base64" }).send();
          const postBalances = balances();
          // Only the network fee leaves this set of accounts. Session funding,
          // refunds and tip transfers move between accounts in the packet.
          const paid = preBalances.reduce((sum, n, i) => sum + n - postBalances[i], 0n);
          charges.set(id, { fee: paid, preBalances, postBalances });
          slots.set(id, slot());
          return id;
        },
      }),
      getSignatureStatuses: (ids: Signature[]) => ({
        send: async () => {
          const { value } = await rpc.getSignatureStatuses(ids).send();
          return { context: { slot: slot() }, value: value.map((s, i) => s && { ...s, slot: slots.get(ids[i]) }) };
        },
      }),
      getTransaction: (id: Signature) => ({
        send: async () => {
          const tx = await rpc.getTransaction(id, { encoding: "base64", maxSupportedTransactionVersion: 1 }).send();
          return tx && { ...tx, slot: slots.get(id), meta: { ...tx.meta, ...charges.get(id) } };
        },
      }),
    } as unknown as ProofCoordinatorOptions["rpc"];
  }

  async function setup(version: 0 | 1, route: "F1" | "F2" | "temporary" | "incremental" | "checkpoint", sponsored: boolean) {
    const authority = await fundedSigner(d.svm),
      sponsor = sponsored ? await fundedSigner(d.svm) : authority,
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

    const fee = sponsored ? 10000n : 5000n;
    const rpc = provider(fee);
    const { sponsor: _, authority: __, ...routes } = options;
    const storage = createMemoryStorage();
    let crash = "";
    const journal = createExecutionJournal({
      ...storage,
      async compareAndSwap(id, old, next) {
        if (crash && next && (JSON.parse(next.slice(65)).events.at(-1)?.status ?? "created") === crash) {
          crash = "";
          throw new Error("simulated journal interruption");
        }
        return storage.compareAndSwap(id, old, next);
      },
    });
    const config: ProofCoordinatorOptions = {
      journal,
      rpc,
      operationId: "claim-" + authority.address,
      policy: {
        version: 1,
        maxPriorityFeeLamports: 0n,
        maxTotalFeeLamports: 200000n,
        maxTipLamports: 0n,
        maxRentLamports: 100000000n,
        maxTransactions: 20,
        maxAttempts: 2,
      },
      request: {
        ...(checkpoint ? observationOnly(b) : b),
        version,
        feePayer: sponsor.address,
        localSigners: sponsored ? [authority.address, sponsor.address] : [authority.address],
        format: route === "F1" || route === "F2" ? route : "auto",
        maxWireBytes: route === "temporary" ? 900 : undefined,
        v0: { ...b.v0, baseFeeLamports: fee },
        v1: { ...b.v1, baseFeeLamports: fee },
      },
      submission: {
        rpcEvidence: { rpc, version, genesisHash: genesis, operations: { submit: true, confirm: true, read: true } },
        delivery: { kind: "rpc" },
        delayMs: 1,
      },
      ...(sponsored ? { sponsorship: options } : { routes }),
    };
    const balance = () => acct(d.svm, sponsor.address).lamports;
    const approve = async (review: Pick<ProofReview, "transaction">) => {
      expect(review.transaction.feePayer).toBe(sponsor.address);
      expect(review.transaction.signerAddresses).toContain(authority.address);
      return sponsored ? [authority, sponsor] : [authority];
    };
    return {
      config,
      claimed,
      approve,
      fee,
      balance,
      authority,
      crashAt: (value: string) => {
        crash = value;
      },
    };
  }

  return { setup, seed, provider, deployment: () => d };
}
