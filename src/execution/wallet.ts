/** Browser-facing wallet review and durable restart helpers. */
export { executeWalletTransaction } from "./wallet/adapter.js";
export { selectWalletVersion, signingFeature } from "./wallet/capabilities.js";
export { WalletSessionError } from "./wallet/session.js";
export { snapshotEffects as snapshotWalletEffects } from "./wallet/review.js";
export type BrowserExecutionInspection = Awaited<ReturnType<typeof import("./browser.js").inspectBrowserExecution>>;
export type * from "./wallet/types.js";
export { openBrowserExecutionStore, inspectBrowserExecution, openObservedBrowserStore, type BrowserStorageEvent } from "./browser.js";
