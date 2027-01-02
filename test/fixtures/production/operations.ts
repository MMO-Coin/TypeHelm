import { deriveExecutionId } from "../../../src/execution/identity.js";
import type { BusinessOperation, BusinessOperationId } from "../../../src/execution/operation.js";
import type { ExecutionIntent } from "../../../src/execution/types.js";
import { key } from "../../proof-f2.js";

export const refund = {
  genesisHash: key(99),
  programAddress: key(100),
  scope: key(42),
  subject: key(43),
  action: "refund",
  nonce: 9007199254740993n,
  beneficiary: key(3),
} satisfies BusinessOperation;

export const refundId = "op:v1:c79fb651a37bb78c5ca752ee6b9e704628d47722f2013cda2c05d7a5eb13077a";

export async function payment(operationId: BusinessOperationId, payer = 2, version: 0 | 1 = 0) {
  const intent = {
    kind: "transaction",
    operationId,
    genesisHash: refund.genesisHash,
    programAddress: refund.programAddress,
    authority: key(1),
    beneficiary: refund.beneficiary,
    feePayer: key(payer),
    instructions: [{ programAddress: refund.programAddress, data: Uint8Array.of(5, 8) }],
    policy: {
      version: 1,
      maxPriorityFeeLamports: 500n,
      maxTotalFeeLamports: 90000n,
      maxRentLamports: 0n,
      maxTipLamports: 0n,
      maxTransactions: 1,
      maxAttempts: 2,
    },
  } satisfies ExecutionIntent;
  const executionId = await deriveExecutionId(intent);
  return { intent, attempt: { executionId, version, step: "direct", stepIndex: 0, attempt: 0 } as const };
}
