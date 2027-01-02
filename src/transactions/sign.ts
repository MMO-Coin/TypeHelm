import { verifyActiveLookups } from "../execution/lookup-binding.js";
import {
  assertIsFullySignedTransaction,
  assertIsTransactionWithinSizeLimit,
  bytesEqual,
  getPublicKeyFromAddress,
  getTransactionSize,
  isKeyPairSigner,
  isSignatureBytes,
  isTransactionModifyingSigner,
  isTransactionPartialSigner,
  verifySignature,
  type Address,
  type FullySignedTransaction,
  type SignatureBytes,
  type Transaction,
  type TransactionSigner,
  type TransactionWithinSizeLimit,
  type TransactionWithBlockhashLifetime,
} from "@solana/kit";
import { walletSupport, type WalletRequirement } from "./capabilities.js";
import { TransactionCompatibilityError } from "./errors.js";
import { copyMessageBytes, verifiedPlan, type PreparedTransaction } from "./prepare.js";

export interface TransactionSigningOptions {
  /** Bind Wallet Standard capabilities to each external Kit adapter by its address. */
  readonly wallets?: readonly (WalletRequirement & { readonly address: Address })[];
  readonly abortSignal?: AbortSignal;
}

export type SignedTransaction = Transaction & TransactionWithBlockhashLifetime & TransactionWithinSizeLimit & FullySignedTransaction;

function resolveSigners(plan: PreparedTransaction, signers: readonly TransactionSigner[], wallets: TransactionSigningOptions["wallets"] = []) {
  const { version, signerAddresses } = plan;
  const byAddress = new Map(signers.map((signer) => [signer.address, signer]));
  const evidence = new Map(wallets.map((wallet) => [wallet.address, wallet]));
  if (
    byAddress.size !== signers.length ||
    evidence.size !== wallets.length ||
    [...byAddress.keys(), ...evidence.keys()].some((address) => !signerAddresses.includes(address))
  )
    throw new TransactionCompatibilityError("UNEXPECTED_SIGNER", "Unexpected or duplicate signer or wallet", { version });

  // Validate the whole set before prompting even the first wallet.
  return signerAddresses.map((address, walletIndex) => {
    const signer = byAddress.get(address);
    if (!signer) throw new TransactionCompatibilityError("MISSING_REQUIRED_SIGNER", "Missing signer " + address, { version, walletIndex });
    const wallet = evidence.get(address);
    if (wallet || !isKeyPairSigner(signer)) {
      if (!wallet || wallet.operation !== "signTransaction" || walletSupport(wallet, version, signerAddresses.length > 1) !== "supported")
        throw new TransactionCompatibilityError("WALLET_VERSION_UNSUPPORTED", "Wallet cannot sign the prepared transaction", { version, walletIndex });
      const allowed = wallet.maxWireBytes;
      if (allowed !== undefined && (!Number.isSafeInteger(allowed) || allowed < plan.size.wireBytes))
        throw new TransactionCompatibilityError("TRANSACTION_TOO_LARGE", "Prepared transaction exceeds wallet limit", {
          version,
          walletIndex,
          actual: plan.size.wireBytes,
          allowed,
        });
    }
    if (isTransactionPartialSigner(signer)) return { address, sign: signer.signTransactions.bind(signer) };
    if (isTransactionModifyingSigner(signer)) return { address, modify: signer.modifyAndSignTransactions.bind(signer) };
    throw new TransactionCompatibilityError("WALLET_VERSION_UNSUPPORTED", "Signing requires a non-sending method", { version, walletIndex });
  });
}

/** Sign only an original in-memory plan. Provide the signer for each required address explicitly.
 * Every adapter receives an isolated unsigned copy. Never invoke a sending signer. */
export async function signPreparedTransaction(
  plan: PreparedTransaction,
  signers: readonly TransactionSigner[],
  options: TransactionSigningOptions = {},
): Promise<SignedTransaction> {
  const { abortSignal } = options;
  abortSignal?.throwIfAborted();
  const { rpc, transaction, route } = verifiedPlan(plan);
  const { version, commitment, verificationSlot: minContextSlot } = plan;
  const ordered = resolveSigners(plan, signers, options.wallets);
  const signatures = { ...transaction.signatures };
  async function checkLifetime() {
    abortSignal?.throwIfAborted();
    if (typeof rpc.getBlockHeight !== "function")
      throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIFETIME", "Signing requires getBlockHeight", { version });
    const genesis = await rpc.getGenesisHash().send({ abortSignal });
    abortSignal?.throwIfAborted();
    if (genesis !== plan.genesisHash)
      throw new TransactionCompatibilityError("CLUSTER_MISMATCH", "Signing endpoint changed cluster", { version, actual: genesis, allowed: plan.genesisHash });
    const height = await rpc.getBlockHeight({ commitment, minContextSlot }).send({ abortSignal });
    abortSignal?.throwIfAborted();
    if (typeof height !== "bigint" || height < 0n)
      throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIFETIME", "Invalid RPC block height", { version });
    if (height > plan.lastValidBlockHeight)
      throw new TransactionCompatibilityError("BLOCKHASH_EXPIRED", "Prepared blockhash expired", {
        version,
        actual: height,
        allowed: plan.lastValidBlockHeight,
      });
    if (route) await verifyActiveLookups(rpc, route, commitment, abortSignal);
    verifiedPlan(plan);
  }
  await checkLifetime();
  for (const [walletIndex, signer] of ordered.entries()) {
    const { address } = signer;
    const copy = {
      messageBytes: copyMessageBytes(transaction.messageBytes),
      signatures: { ...transaction.signatures },
      lifetimeConstraint: { ...transaction.lifetimeConstraint },
    };
    assertIsTransactionWithinSizeLimit(copy);
    const config = { abortSignal, minContextSlot };
    function changed(): never {
      throw new TransactionCompatibilityError("MESSAGE_CHANGED", "Signer changed the prepared transaction", { version, walletIndex });
    }
    function invalid(): never {
      throw new TransactionCompatibilityError("INVALID_SIGNATURE", "Invalid signature response for " + address, { version, walletIndex });
    }
    function checkMessage(candidate: Transaction & Partial<TransactionWithBlockhashLifetime>) {
      if (
        !candidate?.messageBytes ||
        !bytesEqual(candidate.messageBytes, transaction.messageBytes) ||
        candidate.lifetimeConstraint?.blockhash !== plan.blockhash ||
        candidate.lifetimeConstraint.lastValidBlockHeight !== plan.lastValidBlockHeight
      )
        changed();
    }
    let signature: SignatureBytes | null;
    if (signer.sign) {
      const result = await signer.sign([copy], config);
      abortSignal?.throwIfAborted();
      if (!Array.isArray(result) || result.length !== 1 || !result[0] || Object.keys(result[0]).length !== 1 || !Object.hasOwn(result[0], address)) invalid();
      signature = result[0][address];
    } else {
      const result = await signer.modify([copy], config);
      abortSignal?.throwIfAborted();
      if (!Array.isArray(result) || result.length !== 1) invalid();
      const candidate = result[0];
      checkMessage(candidate);
      const keys = Object.keys(candidate.signatures ?? {});
      if (
        keys.length !== plan.signerAddresses.length ||
        keys.some((key, i) => key !== plan.signerAddresses[i] || (key !== address && candidate.signatures[key] !== null))
      )
        invalid();
      signature = candidate.signatures[address];
    }
    checkMessage(copy);
    verifiedPlan(plan);
    if (!(signature instanceof Uint8Array) || !isSignatureBytes(signature)) invalid();
    const detached = Uint8Array.from(signature) as SignatureBytes;
    if (!(await verifySignature(await getPublicKeyFromAddress(address), detached, transaction.messageBytes))) invalid();
    signatures[address] = detached;
    await checkLifetime();
  }
  const signed = Object.freeze({
    messageBytes: copyMessageBytes(transaction.messageBytes),
    lifetimeConstraint: Object.freeze({ ...transaction.lifetimeConstraint }),
    signatures: Object.freeze(signatures),
  });
  assertIsFullySignedTransaction(signed);
  assertIsTransactionWithinSizeLimit(signed);
  if (getTransactionSize(signed) !== plan.size.wireBytes)
    throw new TransactionCompatibilityError("MESSAGE_CHANGED", "Signed wire size differs from the prepared size", { version });
  return signed;
}
