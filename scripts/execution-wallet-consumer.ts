import {
  executeWalletTransaction,
  openBrowserExecutionStore,
  signingFeature,
  snapshotWalletEffects,
  inspectBrowserExecution,
  openObservedBrowserStore,
  type BrowserExecutionInspection,
} from "@typehelm/cli/execution/wallet";
import { createTransactionCoordinator, createExecutionEvidence, createMemoryOperationStore } from "@typehelm/cli/execution";
if (
  [executeWalletTransaction, createTransactionCoordinator, createExecutionEvidence, openBrowserExecutionStore].some((fn) => typeof fn !== "function") ||
  signingFeature !== "solana:signTransaction"
)
  throw Error("Missing execution SDK");
const review = snapshotWalletEffects({ tokenAmounts: [], expectedBalanceChanges: [], minimumOutput: null });
if (!Object.isFrozen(review.expectedBalanceChanges) || typeof openObservedBrowserStore !== "function") throw Error("Invalid wallet review");
const inspect: (...args: Parameters<typeof inspectBrowserExecution>) => Promise<BrowserExecutionInspection> = inspectBrowserExecution;
if (typeof inspect !== "function") throw Error("Missing browser recovery");
createMemoryOperationStore().close();
