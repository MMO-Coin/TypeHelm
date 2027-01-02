import {
  getSignersFromInstruction,
  type Address,
  type Commitment,
  type GetLatestBlockhashApi,
  type GetTransactionApi,
  type Instruction,
  type Rpc,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";
import { TransactionCompatibilityError } from "./errors.js";
import { getTransactionLimits } from "./limits.js";
import { prepareTransaction, simulateRequest, type TransactionPreparationOptions, type TransactionPreparationRpc } from "./prepare.js";
import { readTransaction, type TransactionReadRpc } from "./read.js";
import { SimulationFailure, type ResourceEstimationRequest, type ResourceEstimationRpc } from "./resources.js";
import { signPreparedTransaction, type TransactionSigningOptions } from "./sign.js";
import { submitAndConfirmTransaction, type TransactionSubmissionOptions } from "./submit.js";
import type { TransactionVersion } from "./types.js";

type RequestFields<T> = T extends ResourceEstimationRequest ? Omit<T, "feePayer" | "instructions"> : never;
export type ClientTransactionConfig = RequestFields<ResourceEstimationRequest> &
  TransactionPreparationOptions &
  TransactionSigningOptions &
  Partial<TransactionSubmissionOptions> & { readonly version: TransactionVersion };

type ClientRpc = Rpc<GetLatestBlockhashApi> & Partial<TransactionPreparationRpc>;
type CallOptions = { commitment?: Commitment; abortSignal?: AbortSignal };

function signersFor(payer: TransactionSigner, instructions: readonly Instruction[]) {
  const signers = new Map([[payer.address, payer]]);
  for (const ix of instructions) {
    for (const signer of getSignersFromInstruction(ix)) {
      const previous = signers.get(signer.address);
      if (previous && previous !== signer) throw new TransactionCompatibilityError("UNEXPECTED_SIGNER", "Multiple signers for " + signer.address);
      signers.set(signer.address, signer);
    }
  }
  return [...signers.values()];
}

function checkRpc(rpc: ClientRpc): asserts rpc is ClientRpc & TransactionPreparationRpc {
  for (const field of ["getGenesisHash", "simulateTransaction", "getBlockHeight", "sendTransaction", "getSignatureStatuses"] as const)
    if (typeof rpc[field] !== "function") throw new TransactionCompatibilityError("RPC_VERSION_UNSUPPORTED", "Missing transaction RPC method", { field });
}

/** Pass the returned options to a generated client's sendInstructions, simulate or view.
 * Only sending requires provider evidence and signers. */
export function clientTransactionOptions(config: ClientTransactionConfig) {
  if (config.version === undefined) throw new TransactionCompatibilityError("UNSUPPORTED_TRANSACTION_VERSION", "Select transaction version 0 or 1");
  const { version } = getTransactionLimits(config.version, config.maxWireBytes);
  const settings = { ...config };
  const evidence = config.rpcEvidence;
  if (evidence) settings.rpcEvidence = { ...evidence, operations: { ...evidence.operations } };
  function request(feePayer: Address | TransactionSigner, instructions: readonly Instruction[], call: CallOptions): ResourceEstimationRequest {
    return { ...settings, feePayer, instructions, commitment: call.commitment ?? settings.commitment };
  }
  async function send(rpc: ClientRpc, payer: TransactionSigner, instructions: readonly Instruction[], call: CallOptions) {
    checkRpc(rpc);
    const { rpcEvidence, expectedGenesisHash } = settings;
    if (
      !rpcEvidence ||
      rpcEvidence.rpc !== rpc ||
      rpcEvidence.version !== version ||
      rpcEvidence.genesisHash !== expectedGenesisHash ||
      rpcEvidence.operations.submit !== true ||
      rpcEvidence.operations.confirm !== true
    )
      throw new TransactionCompatibilityError("RPC_VERSION_UNSUPPORTED", "Sending requires submit and confirm evidence for this endpoint and version", {
        version,
      });
    const options = { ...settings, rpcEvidence, abortSignal: call.abortSignal ?? settings.abortSignal };
    const signers = signersFor(payer, instructions);
    const plan = await prepareTransaction(rpc, request(payer, instructions, call), options);
    const signed = await signPreparedTransaction(plan, signers, options);
    return (await submitAndConfirmTransaction(plan, signed, options)).signature;
  }
  async function simulate(rpc: ClientRpc, payer: Address, instructions: readonly Instruction[], call: CallOptions, mode: "transaction" | "view") {
    if (typeof rpc.getGenesisHash !== "function" || typeof rpc.simulateTransaction !== "function")
      throw new TransactionCompatibilityError("RPC_VERSION_UNSUPPORTED", "Simulation requires cluster identity and simulation RPC");
    try {
      const { result } = await simulateRequest(
        rpc as ResourceEstimationRpc,
        request(payer, instructions, call),
        {
          ...settings,
          abortSignal: call.abortSignal ?? settings.abortSignal,
        },
        mode,
      );
      return result.simulation;
    } catch (error) {
      if (error instanceof SimulationFailure) return { ...error.value, returnData: null };
      throw error;
    }
  }
  async function read(rpc: Rpc<GetTransactionApi> & Partial<TransactionReadRpc>, signature: Signature, call: CallOptions = {}) {
    if (typeof rpc.getGenesisHash !== "function") throw new TransactionCompatibilityError("RPC_VERSION_UNSUPPORTED", "Reading requires cluster identity");
    return readTransaction(rpc as TransactionReadRpc, signature, {
      expectedGenesisHash: settings.expectedGenesisHash,
      maxSupportedTransactionVersion: version,
      commitment: (call.commitment ?? settings.commitment) === "finalized" ? "finalized" : "confirmed",
      abortSignal: call.abortSignal ?? settings.abortSignal,
    });
  }
  const runtime = Object.freeze({ version, send, simulate, read });
  const options: CallOptions & { version: TransactionVersion; runtime: typeof runtime } = { version, runtime };
  if (settings.commitment !== undefined) options.commitment = settings.commitment;
  if (settings.abortSignal !== undefined) options.abortSignal = settings.abortSignal;
  return Object.freeze(options);
}
