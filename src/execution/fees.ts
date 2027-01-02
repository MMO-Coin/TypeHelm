import { AccountRole, isWritableRole, type Address, type GetRecentPrioritizationFeesApi, type Instruction, type Rpc } from "@solana/kit";
import { BUDGET } from "../batch-layout.js";
import { estimatePriorityFee, priorityFeeLamports, type DynamicPriorityFeeOptions, type PriorityFeeEstimate } from "../compute.js";
import { JITO_TIP_ACCOUNTS } from "../jito.js";
import type { ProofAction, ProofOperationPlan } from "../proofs/execution.js";
import { TransactionCompatibilityError } from "../transactions/errors.js";
import { checkedLamports } from "../transactions/fees.js";
import type { PreparedTransaction } from "../transactions/prepare.js";
import type { HistoricalTransaction } from "../transactions/read.js";
import type { JournalFees } from "./journal.js";
import type { ExecutionStep } from "./types.js";

function invalid(message: string): never {
  throw new TransactionCompatibilityError("INVALID_FEE_QUOTE", message);
}
function unavailable(message: string): never {
  throw new TransactionCompatibilityError("FEE_UNAVAILABLE", message);
}
function cap(field: string, actual: bigint, allowed: bigint) {
  if (actual > allowed) throw new TransactionCompatibilityError("FEE_CAP_EXCEEDED", "Exceeded " + field, { field, actual, allowed });
}
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const network = (fees: JournalFees) => fees.baseLamports + fees.priorityLamports;

export type FeeRpc = Partial<Rpc<GetRecentPrioritizationFeesApi>>;
export async function sampleExecutionFee(
  rpc: FeeRpc,
  payer: Address,
  instructions: readonly Instruction[],
  slot: bigint,
  options: DynamicPriorityFeeOptions,
  abortSignal?: AbortSignal,
) {
  if (!rpc.getRecentPrioritizationFees) return unavailable("Missing priority fee RPC");
  const writable = new Set([payer]);
  for (const ix of instructions) for (const account of ix.accounts ?? []) if (isWritableRole(account.role)) writable.add(account.address);
  if (writable.size > 128) invalid("Too many writable fee accounts");
  const samples = await rpc.getRecentPrioritizationFees([...writable]).send({ abortSignal });
  abortSignal?.throwIfAborted();
  try {
    return Object.freeze(estimatePriorityFee(samples, slot, options));
  } catch (cause) {
    throw new TransactionCompatibilityError("INVALID_FEE_QUOTE", "Invalid, insufficient or stale fee samples", { slot }, { cause });
  }
}

export function checkFeeAge(market: PriorityFeeEstimate | undefined, slot: bigint) {
  if (market && (slot < market.contextSlot || slot - market.newestSlot > 10n)) invalid("Expired priority fee quote");
}

// Count the transfer in the signed packet, never an amount reported by a relay.
export function proofTips(payer: Address, instructions: readonly Instruction[]) {
  let total = 0n;
  for (const { programAddress, accounts, data } of instructions) {
    if (!accounts?.some((a) => JITO_TIP_ACCOUNTS.includes(a.address))) continue;
    if (
      programAddress !== "11111111111111111111111111111111" ||
      accounts.length !== 2 ||
      accounts[0].address !== payer ||
      accounts[0].role !== AccountRole.WRITABLE_SIGNER ||
      !JITO_TIP_ACCOUNTS.includes(accounts[1].address) ||
      accounts[1].role !== AccountRole.WRITABLE ||
      data?.length !== 12
    )
      invalid("Unexpected tip account");
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (view.getUint32(0, true) !== 2) invalid("Unsupported tip instruction");
    total += view.getBigUint64(4, true);
  }
  return total;
}

function signedPriority(tx: HistoricalTransaction, allowImplicit: boolean) {
  if (tx.version === 1) return checkedLamports(tx.transactionConfig?.priorityFeeLamports ?? 0n, "priorityFeeLamports", 1);
  const fields = new Map<number, DataView>();
  for (const { programAddress, data } of tx.instructions) {
    if (programAddress !== BUDGET) continue;
    if (!data || ![1, 2, 3, 4].includes(data[0]) || fields.has(data[0]) || data.length !== (data[0] === 3 ? 9 : 5)) invalid("Invalid signed compute budget");
    fields.set(data[0], new DataView(data.buffer, data.byteOffset, data.byteLength));
  }
  if (allowImplicit && fields.size === 0) return 0n;
  const units = fields.get(2)?.getUint32(1, true);
  if (!units) invalid("Missing signed compute limit");
  return priorityFeeLamports(units, fields.get(3)?.getBigUint64(1, true) ?? 0n);
}

/** For an isolated close, the funder's credit must match the whole PDA balance.
 * If the funder paid the network fee, their net balance change is smaller. */
export function reconcileRentRefund(tx: HistoricalTransaction, account: Address, funder: Address) {
  return verifyRefund(tx, account, funder, 0n);
}

function verifyRefund(tx: HistoricalTransaction, account: Address, funder: Address, outgoingTip: bigint) {
  const { meta, accountKeys, version } = tx;
  if (!meta || meta.err !== null || version === "legacy" || meta.fee == null) return unavailable("Missing successful cleanup receipt");
  const balance = (address: Address, balances: readonly bigint[]) => {
    const value = balances?.[accountKeys.indexOf(address)];
    if (value == null) return unavailable("Missing rent balance evidence");
    return checkedLamports(value, "accountBalance", version);
  };
  const refundLamports = balance(account, meta.preBalances);
  const networkFeeLamports = checkedLamports(meta.fee, "fee", version);
  const credit = balance(funder, meta.postBalances) - balance(funder, meta.preBalances) + (funder === tx.feePayer ? networkFeeLamports + outgoingTip : 0n);
  if (!refundLamports || balance(account, meta.postBalances) !== 0n || credit !== refundLamports) invalid("Unverified rent refund to original funder");
  return { refundLamports, networkFeeLamports, funder };
}

/** RPC metadata is execution evidence, not part of the signature. A failed
 * transaction pays the network fee but its transfers are rolled back. */
export function receiptFees(tx: HistoricalTransaction, step: ExecutionStep, session?: Address, allowImplicit = false): JournalFees {
  const meta = tx.meta;
  if (meta?.fee == null || meta.err === undefined || tx.version === "legacy") return unavailable("Missing historical execution fee");
  const total = checkedLamports(meta.fee, "fee", tx.version);
  const priorityLamports = signedPriority(tx, allowImplicit);
  const tipLamports = meta.err === null ? proofTips(tx.feePayer, tx.instructions) : 0n;
  if (total < priorityLamports) invalid("Historical fee below signed bid");
  let rentLamports = 0n,
    refundLamports = 0n;
  if (meta.err === null && session && (step === "open" || step === "finish" || step === "cancel")) {
    const index = tx.accountKeys.indexOf(session);
    const pre = meta.preBalances?.[index],
      post = meta.postBalances?.[index];
    if (pre == null || post == null) return unavailable("Missing session balance history");
    const delta = checkedLamports(post, "postBalance", tx.version) - checkedLamports(pre, "preBalance", tx.version);
    if (step === "open") {
      if (delta <= 0n) invalid("Missing session funding");
      rentLamports = delta;
    } else {
      if (post !== 0n || delta >= 0n) invalid("Missing session closure");
      // The proof plan pins the funder to the fee payer. Only compensate for
      // the network fee and validated tip transfers in the signed packet.
      refundLamports = verifyRefund(tx, session, tx.feePayer, tipLamports).refundLamports;
    }
  }
  return Object.freeze({
    baseLamports: total - priorityLamports,
    priorityLamports,
    tipLamports,
    rentLamports,
    refundLamports,
  });
}

export interface PacketAllowance {
  readonly total: bigint;
  readonly priority: bigint;
  readonly market?: PriorityFeeEstimate;
}

export function createExecutionBudget(plan: ProofOperationPlan) {
  const { limits, steps, adaptiveFees, intent, sessionAddress } = plan;
  const charged = new Map<string, JournalFees>();
  let paid = { baseLamports: 0n, priorityLamports: 0n, tipLamports: 0n, rentLamports: 0n, refundLamports: 0n, failedFeeLamports: 0n, failedAttempts: 0 };
  const base = (action: ProofAction) => action.step.fees.baseFeeLamports ?? unavailable("Unknown packet base fee");
  const tip = (action: ProofAction) => proofTips(intent.feePayer, action.step.request.instructions);
  cap(
    "maxTipLamports",
    steps.reduce((sum, a) => sum + tip(a), 0n),
    limits.maxTipLamports,
  );

  function allowance(action: ProofAction) {
    // Do not spend a later packet's base cost on today's priority bid.
    const following = action.kind === "cancel" ? [] : steps.slice(steps.indexOf(action) + 1);
    const reserve = following.reduce((sum, a) => sum + base(a), 0n);
    const available = limits.maxTotalFeeLamports - network(paid) - reserve;
    const quoted = action.step.fees.transactionFeeLamports ?? unavailable("Missing packet quote");
    const packetCap = action.step.request.maxTransactionFeeLamports ?? limits.maxTotalFeeLamports;
    const total = min(available, min(packetCap, adaptiveFees ? base(action) + limits.maxPriorityFeeLamports : quoted));
    cap("maxTotalFeeLamports", base(action), total);
    cap("maxTipLamports", paid.tipLamports + tip(action), limits.maxTipLamports);
    return { total, priority: min(limits.maxPriorityFeeLamports, total - base(action)) };
  }
  function check(action: ProofAction, fees: JournalFees) {
    const { total, priority } = allowance(action);
    cap("maxPriorityFeeLamports", fees.priorityLamports, priority);
    cap("maxTransactionFeeLamports", network(fees), total);
    cap("maxRentLamports", paid.rentLamports + fees.rentLamports, limits.maxRentLamports);
    cap("maxTipLamports", paid.tipLamports + fees.tipLamports, limits.maxTipLamports);
  }
  function quote(action: ProofAction, tx: PreparedTransaction): JournalFees {
    const total = tx.transactionFeeLamports ?? unavailable("Missing final simulation fee");
    const priorityLamports = tx.resources.priorityFeeLamports;
    if (total < priorityLamports) invalid("Inconsistent final fee");
    const fees = Object.freeze({
      baseLamports: total - priorityLamports,
      priorityLamports,
      tipLamports: tip(action),
      rentLamports: action.kind === "open" ? limits.maxRentLamports : 0n,
      refundLamports: 0n,
    });
    check(action, fees);
    return fees;
  }
  function record(action: ProofAction, tx: HistoricalTransaction, expected?: JournalFees | null) {
    const fees = receiptFees(tx, action.kind, sessionAddress);
    if (expected && (expected.baseLamports !== fees.baseLamports || expected.priorityLamports !== fees.priorityLamports))
      invalid("Charged fee differs from reviewed transaction");
    const previous = charged.get(tx.signature);
    if (previous) {
      if (Object.keys(previous).some((k) => previous[k as keyof JournalFees] !== fees[k as keyof JournalFees])) invalid("Conflicting fee history");
      return;
    }
    check(action, fees);
    charged.set(tx.signature, fees);
    paid = {
      baseLamports: paid.baseLamports + fees.baseLamports,
      priorityLamports: paid.priorityLamports + fees.priorityLamports,
      tipLamports: paid.tipLamports + fees.tipLamports,
      rentLamports: paid.rentLamports + fees.rentLamports,
      refundLamports: paid.refundLamports + fees.refundLamports,
      failedAttempts: paid.failedAttempts + Number(tx.err !== null),
      failedFeeLamports: paid.failedFeeLamports + (tx.err === null ? 0n : network(fees)),
    };
  }
  function snapshot(reserved?: JournalFees | null, signature?: string) {
    // A receipt can be verified before the journal rotates to the next step.
    if (signature && charged.has(signature)) reserved = null;
    const reservedFeeLamports = reserved ? network(reserved) : 0n;
    return Object.freeze({
      ...paid,
      networkFeeLamports: network(paid),
      reservedFeeLamports,
      remainingFeeLamports: limits.maxTotalFeeLamports - network(paid) - reservedFeeLamports,
      reservedTipLamports: reserved?.tipLamports ?? 0n,
      remainingTipLamports: limits.maxTipLamports - paid.tipLamports - (reserved?.tipLamports ?? 0n),
      outstandingRentLamports: paid.rentLamports > paid.refundLamports ? paid.rentLamports - paid.refundLamports : 0n,
      reservedRentLamports: reserved?.rentLamports ?? 0n,
    });
  }
  return { allowance, quote, record, snapshot };
}
