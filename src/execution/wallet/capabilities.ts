import { walletSupport, type WalletRequirement } from "../../transactions/capabilities.js";
import { TransactionCompatibilityError } from "../../transactions/errors.js";
import { getTransactionLimits } from "../../transactions/limits.js";
import type { TransactionVersion } from "../../transactions/types.js";

export const signingFeature = "solana:signTransaction";

/** Choose before constructing a request. Never reinterpret a v1 request or its RPC evidence as v0. */
export function selectWalletVersion(
  wallets: readonly WalletRequirement[],
  {
    version = 0,
    allowV0Fallback = false,
    signerCount = wallets.length,
  }: { version?: TransactionVersion; allowV0Fallback?: boolean; signerCount?: number } = {},
): TransactionVersion {
  getTransactionLimits(version);
  if (!wallets.length || !Number.isSafeInteger(signerCount) || signerCount < wallets.length)
    throw new TransactionCompatibilityError("MISSING_REQUIRED_SIGNER", "Expected at least one wallet and a valid signer count");
  const support = (v: TransactionVersion) => wallets.map((w) => (w.operation === "signTransaction" ? walletSupport(w, v, signerCount > 1) : "unsupported"));
  const reports = support(version);
  if (reports.every((v) => v === "supported")) return version;
  const unknown = reports.includes("unknown");
  if (!unknown && version === 1 && allowV0Fallback === true && support(0).every((v) => v === "supported")) return 0;
  const actual = unknown ? "unknown" : "unsupported";
  throw new TransactionCompatibilityError("WALLET_VERSION_UNSUPPORTED", "Wallet signing support is " + actual, {
    version,
    walletIndex: reports.indexOf(actual),
    actual,
  });
}
