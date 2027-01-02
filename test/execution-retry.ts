import { blockhash, generateKeyPairSigner, getBase64EncodedWireTransaction, getSignatureFromTransaction, type Commitment } from "@solana/kit";
import { vi } from "vitest";
import { deriveExecutionId, executionMessageDigest } from "../src/execution/identity.js";
import { createMemoryJournal } from "../src/execution/memory.js";
import type { HistoryRpc } from "../src/execution/reconciliation.js";
import { prepareTransaction, signPreparedTransaction, type TransactionPreparationRpc } from "../src/transactions.js";
import { key } from "./proof-f2.js";
import { example, append } from "./execution-journal.js";

export const reply = (value: unknown) => ({ send: async () => value });
export const hang = () => ({ send: () => new Promise<never>(() => {}) });
export const lost = () => ({
  send: async () => {
    throw new TypeError("connection lost");
  },
});
export const status = (level: Commitment | null = null, err: unknown = null, slot = 109n, bank = 115n) =>
  reply({ context: { slot: bank }, value: [level ? { confirmationStatus: level, err, slot } : null] });

export async function setup(version: 0 | 1 = 0, maxAttempts = 3, commitment: "confirmed" | "finalized" = "confirmed") {
  const payer = await generateKeyPairSigner();
  const base = (await example("test:delivery", version)).intent;
  const intent = { ...base, authority: payer.address, feePayer: payer.address, policy: { ...base.policy, maxAttempts } };
  const { genesisHash } = intent;
  const methods = {
    getGenesisHash: vi.fn(() => reply(genesisHash)),
    getAccountInfo: () =>
      reply({ context: { slot: 101n }, value: { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] } }),
    getLatestBlockhash: vi.fn(() => reply({ context: { slot: 100n }, value: { blockhash: blockhash(key(15)), lastValidBlockHeight: 700n } })),
    getBlockHeight: vi.fn(() => reply(700n)),
    simulateTransaction: vi.fn(() =>
      reply({ context: { slot: 101n }, value: { err: null, fee: 5000n, unitsConsumed: 50000n, loadedAccountsDataSize: 64000 } }),
    ),
    getSignatureStatuses: vi.fn(() => status()),
    getTransaction: vi.fn(() => reply(null)),
    sendTransaction: vi.fn((_wire: string, _config: unknown) => reply(signature)),
  };
  const rpc = methods as unknown as TransactionPreparationRpc & HistoryRpc;
  const expectedGenesisHash = genesisHash;
  const request = { version, feePayer: payer.address, instructions: intent.instructions, commitment };
  const plan = await prepareTransaction(rpc, request, { expectedGenesisHash });
  const signed = await signPreparedTransaction(plan, [payer]);
  methods.getBlockHeight.mockClear();
  const signature = getSignatureFromTransaction(signed);
  const wire = getBase64EncodedWireTransaction(signed);
  const executionId = await deriveExecutionId(intent);
  const journal = createMemoryJournal();
  const handle = await journal.begin(intent, { executionId, attempt: 0, stepIndex: 0, step: "direct", version });
  const { verificationSlot, blockhash: hash, lastValidBlockHeight } = plan;
  const messageDigest = await executionMessageDigest(plan.messageBytes);
  await append(handle, { status: "planned" });
  await append(handle, { status: "prepared", preparation: { messageDigest, blockhash: hash, lastValidBlockHeight, verificationSlot } });
  await append(handle, { status: "awaiting-signatures" });
  await append(handle, { status: "signed", messageDigest, signature });
  const options = {
    rpcEvidence: { rpc, version, genesisHash, operations: { submit: true, confirm: true, read: true } },
    delivery: { kind: "rpc" as const },
    delayMs: 1,
    timeoutMs: 1000,
  };
  const history = { expectedGenesisHash, providers: [rpc], timeoutMs: 1000 };
  const record = (err: unknown = null, slot = 109n) => ({ slot, version, transaction: [wire, "base64"], meta: { err } });
  function land(level: Commitment = "confirmed", err: unknown = null, slot = 109n) {
    methods.getSignatureStatuses.mockReturnValue(status(level, err, slot));
    methods.getTransaction.mockReturnValue(reply(record(err, slot)));
  }
  return { handle, journal, executionId, signature, wire, rpc, methods, options, plan, signed, history, record, land, request, payer };
}
