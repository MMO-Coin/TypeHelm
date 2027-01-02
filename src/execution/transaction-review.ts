import type { Address, TransactionSigner } from "@solana/kit";
import { executionMessageDigest } from "./identity.js";
import { ExecutionError } from "./errors.js";
import type { JournalFees, JournalHandle } from "./journal.js";
import type { BusinessOperationId } from "./operation.js";
import type { TransactionIntent } from "./transaction-budget.js";
import type { ExecutionId } from "./types.js";
import type { PreparedTransaction } from "../transactions/prepare.js";

export interface TransactionReview {
  readonly operationId: BusinessOperationId;
  readonly executionId: ExecutionId;
  readonly authority: Address;
  readonly beneficiary: Address;
  readonly programAddress: Address;
  readonly delivery: "rpc" | "protected";
  readonly protectedChannel?: string;
  readonly instructions: TransactionIntent["instructions"];
  readonly transaction: PreparedTransaction;
  readonly fees: JournalFees;
}
export type ApproveTransaction = (review: TransactionReview) => Promise<readonly TransactionSigner[]>;

export async function recordReview(
  handle: JournalHandle,
  intent: TransactionIntent,
  operationId: BusinessOperationId,
  delivery: TransactionReview["delivery"],
  transaction: PreparedTransaction,
  fees: JournalFees,
  protectedChannel?: string,
): Promise<TransactionReview> {
  const { verificationSlot, blockhash, lastValidBlockHeight } = transaction;
  const { authority, beneficiary, programAddress } = intent;
  if (
    transaction.feePayer !== intent.feePayer ||
    transaction.genesisHash !== intent.genesisHash ||
    transaction.version !== handle.entry.state.version ||
    !transaction.signerAddresses.includes(authority)
  )
    throw new ExecutionError("EXECUTION_ATTEMPT_MISMATCH", "Prepared signer or transaction scope differs from the intent");
  const messageDigest = await executionMessageDigest(transaction.messageBytes);
  await handle.append(
    { ...handle.entry.state, status: "prepared", preparation: { verificationSlot, blockhash, lastValidBlockHeight, messageDigest } },
    { fees },
  );
  await handle.append({ ...handle.entry.state, status: "awaiting-signatures" });
  return Object.freeze({
    operationId,
    executionId: handle.entry.state.executionId,
    authority,
    beneficiary,
    programAddress,
    delivery,
    protectedChannel,
    transaction,
    fees,
    get instructions() {
      return structuredClone(intent.instructions);
    },
  });
}
