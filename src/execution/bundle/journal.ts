import { isBlockhash, isSignature, type Blockhash, type Signature } from "@solana/kit";
import { isU64 } from "../../proofs/metadata.js";
import { validateBundleReceipt } from "../delivery/receipt.js";
import type { BundleQuery, BundleReceipt } from "../delivery/types.js";
import { ExecutionError } from "../errors.js";
import type { LeaseHandle } from "../lease.js";
import { digest, type BundleIntent } from "./identity.js";
import type { BundleStatus } from "./types.js";

interface MemberRecord {
  signature: Signature;
  messageDigest: string;
  blockhash: Blockhash;
  verificationSlot: string;
  network: string;
  priority: string;
}
export interface BundleRecord {
  intentId: string;
  members: MemberRecord[];
  status: BundleStatus | "submitting";
  receipt: BundleReceipt | null;
}
const prefix = "bundle:v1:";
function corrupt(): never {
  throw new ExecutionError("JOURNAL_CORRUPTED", "Invalid protected bundle record");
}
function decimal(s: string) {
  return typeof s === "string" && /^(0|[1-9][0-9]{0,19})$/.test(s) && isU64(BigInt(s));
}

export async function bundleQuery(plan: BundleIntent, channel: string, members: MemberRecord[]): Promise<BundleQuery> {
  const signatures = Object.freeze(members.map((m) => m.signature));
  if (
    members.length !== plan.members.length ||
    new Set(signatures).size !== members.length ||
    members.some(
      (m) =>
        !isSignature(m.signature) ||
        !isBlockhash(m.blockhash) ||
        !/^([0-9a-f]{64})$/.test(m.messageDigest) ||
        !decimal(m.verificationSlot) ||
        !decimal(m.network) ||
        !decimal(m.priority) ||
        BigInt(m.priority) > BigInt(m.network),
    )
  )
    corrupt();
  const bundleId = await digest(["typehelm:bundle-packets:v1", plan.intentId, members]);
  return Object.freeze({ channel, bundleId, operationId: plan.primary.operationId, signatures });
}

// A successful compare-and-swap is the one-shot send permit. Never store
// reusable wire bytes, wallet secrets or provider credentials.
export async function bundleJournal(handle: LeaseHandle, plan: BundleIntent, channel: string) {
  const { operationId } = plan.primary;
  let previous = await handle.store.read(operationId);
  let record: BundleRecord | undefined;
  if (previous !== null) {
    if (!previous.startsWith(prefix)) throw new ExecutionError("RECOVERY_REQUIRED", "Operation already belongs to a different execution");
    try {
      const [checksum, data] = JSON.parse(previous.slice(prefix.length));
      if (
        !data ||
        checksum !== (await digest(data)) ||
        !Array.isArray(data.members) ||
        !["submitting", "pending", "disputed", "completed"].includes(data.status)
      )
        corrupt();
      if (data.intentId !== plan.intentId) throw new ExecutionError("EXECUTION_ID_MISMATCH", "Bundle order, settings or operation changed");
      const query = await bundleQuery(plan, channel, data.members);
      if (data.receipt !== null) {
        if (data.receipt.status === "landed") {
          if (!decimal(data.receipt.slot)) corrupt();
          data.receipt.slot = BigInt(data.receipt.slot);
        }
        data.receipt = validateBundleReceipt(query, data.receipt);
      }
      if (data.status === "completed" && data.receipt?.status !== "landed") corrupt();
      record = data;
    } catch (error) {
      if (error instanceof ExecutionError && error.code === "EXECUTION_ID_MISMATCH") throw error;
      corrupt();
    }
  }
  return {
    record,
    async save(next: BundleRecord) {
      const body = JSON.parse(JSON.stringify(next, (_, v) => (typeof v === "bigint" ? String(v) : v)));
      const raw = prefix + JSON.stringify([await digest(body), body]);
      handle.assertCurrent();
      if (!(await handle.store.compareAndSwap(operationId, previous, raw))) throw new ExecutionError("RECOVERY_REQUIRED", "Bundle journal changed");
      previous = raw;
    },
  };
}
