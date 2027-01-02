import { ExecutionError } from "./errors.js";

// Keep the process-local check off persisted records and frozen SDK interfaces.
// The driver also checks ownership inside every conditional write.
const fences = new WeakMap<object, () => void>();
const recipients = new WeakMap<object, string>();
export function pinRecipient(store: object, beneficiary: string) {
  recipients.set(store, beneficiary);
}
export function assertRecipient(store: object, beneficiary: string) {
  const pinned = recipients.get(store);
  if (pinned !== undefined && pinned !== beneficiary) throw new ExecutionError("EXECUTION_ID_MISMATCH", "Reserved beneficiary changed");
}
export function bindFence<T extends object>(target: T, check: () => void): T {
  fences.set(target, check);
  return target;
}
export function inheritFence(target: object, source: object) {
  const check = fences.get(source);
  if (check) bindFence(target, check);
  const recipient = recipients.get(source);
  if (recipient !== undefined) pinRecipient(target, recipient);
}
export function assertFence(target: object) {
  fences.get(target)?.();
}
export function lostOwnership(): never {
  throw new ExecutionError("RECOVERY_REQUIRED", "Execution ownership expired or changed. Reopen and reconcile the original operation.");
}
