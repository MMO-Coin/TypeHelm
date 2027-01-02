import { deriveBusinessOperationId, snapshotOperation, type BusinessOperation, type BusinessOperationId } from "./operation.js";
import { assertSameOperation } from "./operation-conflict.js";

export type BusinessOperationBinding = BusinessOperation & { readonly operationId: BusinessOperationId };

/**
 * Bind trusted economic inputs before preparing a transaction. Pass the original
 * binding when another client reopens the same obligation. The store still owns
 * admission and the execution journal still owns the attempt.
 */
export async function bindBusinessOperation(input: BusinessOperation, prior?: BusinessOperationBinding): Promise<BusinessOperationBinding> {
  const operation = snapshotOperation(input);
  const expected = prior === undefined ? undefined : { ...snapshotOperation(prior), operationId: prior.operationId };
  const binding = Object.freeze({ ...operation, operationId: await deriveBusinessOperationId(operation) });
  if (expected) assertSameOperation(binding, expected);
  return binding;
}
