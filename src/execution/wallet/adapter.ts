import { bytesEqual, getTransactionDecoder, getTransactionEncoder, isSignerRole, type Address, type TransactionPartialSigner } from "@solana/kit";
import { TransactionCompatibilityError } from "../../transactions/errors.js";
import { createTransactionCoordinator, resumeTransactionExecution, type TransactionCoordinatorOptions } from "../transaction-coordinator.js";
import type { ExecutionId } from "../types.js";
import { signingFeature, selectWalletVersion } from "./capabilities.js";
import { snapshotEffects, walletReview } from "./review.js";
import { openWalletSession, WalletSessionError, type WalletSession } from "./session.js";
import type { WalletAccount, WalletChain, WalletExecutionOptions } from "./types.js";

interface SignFeature {
  signTransaction(input: { account: WalletAccount; chain: WalletChain; transaction: Uint8Array }): Promise<readonly { signedTransaction: Uint8Array }[]>;
}

function adapter(session: WalletSession, member: WalletSession["members"][number]): TransactionPartialSigner {
  const { address } = member.requirement;
  return {
    address,
    async signTransactions(transactions) {
      if (transactions.length !== 1) throw new TypeError("Expected one approved transaction");
      const [original] = transactions;
      const encoder = getTransactionEncoder();
      const transaction = Uint8Array.from(encoder.encode(original));
      const results = await session.prompt(() => {
        const { features, account, chain } = member.current();
        const feature = features[signingFeature] as SignFeature;
        return feature.signTransaction({ account, chain, transaction });
      });
      const bytes = Array.isArray(results) && results.length === 1 ? results[0]?.signedTransaction : null;
      if (!(bytes instanceof Uint8Array) || bytes.length !== transaction.length)
        throw new TransactionCompatibilityError("INVALID_SIGNATURE", "Expected one signed wallet packet of the reviewed size");
      const wire = Uint8Array.from(bytes);
      const signed = getTransactionDecoder().decode(wire);
      if (!bytesEqual(signed.messageBytes, original.messageBytes))
        throw new TransactionCompatibilityError("MESSAGE_CHANGED", "Wallet changed the reviewed message");
      const signature = signed.signatures[address];
      // Re-encode the isolated original with just this slot filled. The coordinator verifies the signature itself.
      if (!signature || !bytesEqual(wire, encoder.encode({ ...original, signatures: { ...original.signatures, [address]: signature } })))
        throw new TransactionCompatibilityError("INVALID_SIGNATURE", "Expected only the requested wallet signature");
      return [{ [address]: signature }];
    },
  };
}

/** One approval for one exact simulated packet. No wallet may send it or replace its message. */
export async function executeWalletTransaction(
  options: Omit<TransactionCoordinatorOptions, "wallets">,
  wallet: WalletExecutionOptions,
  resumeId?: ExecutionId,
) {
  const { chain, approve } = wallet;
  const coSigners = [...(wallet.coSigners ?? [])];
  const effects = snapshotEffects(wallet.effects);
  const { policy, lookup } = structuredClone({ policy: options.policy, lookup: options.request.lookupSnapshot });
  const session = openWalletSession(wallet.wallets, chain, options.operation.genesisHash, options.submission.abortSignal);
  try {
    const wallets = session.members.map((m) => m.requirement);
    const signers = [...session.members.map((m) => adapter(session, m)), ...coSigners];
    const addresses = new Set(signers.map((s) => s.address));
    if (addresses.size !== signers.length) throw new TransactionCompatibilityError("UNEXPECTED_SIGNER", "Duplicate wallet or co-signer");
    function qualify(required: readonly Address[], version: 0 | 1 = 0) {
      if (required.some((a) => !addresses.has(a))) throw new TransactionCompatibilityError("MISSING_REQUIRED_SIGNER", "Missing wallet or co-signer");
      if (required.length !== addresses.size) throw new TransactionCompatibilityError("UNEXPECTED_SIGNER", "Unrelated wallet or co-signer");
      selectWalletVersion(wallets, { version, signerCount: required.length });
    }
    // Decline an ineligible new route before the journal binds the operation to its version.
    // A restart may only need to reconcile an earlier submission.
    if (resumeId === undefined) {
      const required = new Set<Address>([options.request.feePayer]);
      for (const ix of options.request.instructions) for (const account of ix.accounts ?? []) if (isSignerRole(account.role)) required.add(account.address);
      qualify([...required], options.request.version);
    }
    const input = { ...options, wallets, submission: { ...options.submission, abortSignal: session.signal } };
    const coordinator = resumeId === undefined ? await createTransactionCoordinator(input) : await resumeTransactionExecution(input, resumeId);
    const status = await coordinator.execute(async (review) => {
      const { version, signerAddresses, size } = review.transaction;
      qualify(signerAddresses, version);
      for (const { maxWireBytes } of wallets) {
        if (maxWireBytes !== undefined && (!Number.isSafeInteger(maxWireBytes) || maxWireBytes < size.wireBytes))
          throw new TransactionCompatibilityError("TRANSACTION_TOO_LARGE", "Prepared packet exceeds wallet limit", {
            version,
            actual: size.wireBytes,
            allowed: maxWireBytes,
          });
      }
      const summary = walletReview(review, chain, effects, policy, lookup);
      if ((await session.prompt(() => approve(summary, session.signal))) !== true) throw new WalletSessionError("WALLET_REJECTED");
      return signers;
    });
    return Object.freeze({ operationId: coordinator.operationId, executionId: coordinator.executionId, status });
  } finally {
    session.close();
  }
}
