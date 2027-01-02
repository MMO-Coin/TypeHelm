import { AccountRole, address, blockhash, type Address, type Base64EncodedWireTransaction, type Signature } from "@solana/kit";
import { vi } from "vitest";
import type { AtomicBundleRelay, BundleQuery, BundleReceipt } from "../src/execution.js";
import type { ProtectedBundleOptions, BundleReview } from "../src/execution/node.js";
import { JITO_TIP_ACCOUNTS } from "../src/jito.js";
import { transactionExample } from "./transaction-execution.js";
import { leaseFile } from "./execution-lease.js";
import { reply } from "./execution-retry.js";
import { key } from "./proof-f2.js";

export function transfer(payer: Address, recipient: Address, lamports: bigint) {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true);
  view.setBigUint64(4, lamports, true);
  return {
    programAddress: address("11111111111111111111111111111111"),
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: recipient, role: AccountRole.WRITABLE },
    ],
    data,
  };
}

export async function bundleExample(count = 2, version: 0 | 1 = 0) {
  const f = await transactionExample(version);
  const { options: o, payer, methods } = f;
  const file = leaseFile();
  const leases = await file.open(true);
  const tip = { recipient: JITO_TIP_ACCOUNTS[0], lamports: 1000n };
  const state: {
    visible: number;
    slot: bigint;
    block: Signature[];
    history: Map<Signature, Base64EncodedWireTransaction>;
    fee: bigint;
    failed: boolean;
    wire?: Base64EncodedWireTransaction;
  } = {
    visible: count,
    slot: 109n,
    block: [],
    history: new Map(),
    fee: 5000n,
    failed: false,
  };
  const getTransaction = vi.fn((signature: Signature) => {
    const wire = state.history.get(signature);
    const i = [...state.history.keys()].indexOf(signature);
    return reply(
      wire && i < state.visible
        ? {
            slot: i === 0 ? 109n : state.slot,
            version,
            transaction: [state.wire ?? wire, "base64"],
            meta: { err: state.failed ? { InstructionError: [0, 1] } : null, fee: state.fee },
          }
        : null,
    );
  });
  const getBlock = vi.fn(() => reply({ blockhash: blockhash(key(35)), signatures: state.block }));
  const rpc = Object.assign(methods, { getTransaction, getBlock }) as unknown as ProtectedBundleOptions["rpc"];
  const groups = Array.from({ length: count }, (_, i) => ({
    operation: { ...o.operation, nonce: BigInt(i + 1) },
    authority: payer.address,
    request: {
      feePayer: payer.address,
      version,
      instructions: [
        { ...f.instructions[0], data: Uint8Array.of(1, i) },
        { ...f.instructions[0], data: Uint8Array.of(2, i) },
        ...(i === count - 1 ? [transfer(payer.address, tip.recipient, tip.lamports)] : []),
      ],
    },
    rpcEvidence: { ...o.submission.rpcEvidence, rpc },
  }));
  const land = (query: BundleQuery, packets: readonly Base64EncodedWireTransaction[]) => {
    state.block = [...query.signatures];
    query.signatures.forEach((s, i) => state.history.set(s, packets[i]));
  };
  const send = vi.fn<AtomicBundleRelay["send"]>(async (query, packets) => {
    land(query, packets);
    return receipt(query, "accepted");
  });
  const lookup = vi.fn<AtomicBundleRelay["lookup"]>(async (query) => receipt(query, "landed"));
  const approve = vi.fn(async (review: BundleReview) => review.members.map(() => [payer]));
  const simulateBundle = vi.fn<ProtectedBundleOptions["simulateBundle"]>(async () => "verified");
  const verifyEffects = vi.fn<ProtectedBundleOptions["verifyEffects"]>(async () => "verified");
  const options: ProtectedBundleOptions = {
    leases,
    workerId: "bundle",
    rpc,
    groups,
    relay: { atomic: true, channel: "fixture", send, lookup },
    tip,
    policy: { ...o.policy, maxTotalFeeLamports: BigInt(count) * 5000n + 1000n, maxTipLamports: 1000n, maxTransactions: 5 },
    simulateBundle,
    verifyEffects,
  };
  return { ...f, file, leases, options, state, send, lookup, land, approve, simulateBundle, verifyEffects, groups, tip, getBlock, getTransaction };
}

export function receipt(query: BundleQuery, status: BundleReceipt["status"]): BundleReceipt {
  const common = { ...query, receiptId: "fixture-1" };
  return status === "landed" ? { ...common, status, slot: 109n } : { ...common, status };
}
