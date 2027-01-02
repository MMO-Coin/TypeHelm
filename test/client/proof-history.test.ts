import {
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase58Decoder,
  getSignatureFromTransaction,
  getTransactionEncoder,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
  type Instruction,
} from "@solana/kit";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { buildIdl } from "../../src/compiler/idl.js";
import { generate } from "../../src/compiler/index.js";
import { readProofTransaction } from "../../src/proofs/history.js";
import { encodeCompleteProof } from "../../src/proofs/encoding.js";
import { planProofExecution } from "../../src/proofs/planner.js";
import { writeClient } from "../../src/tools/clientgen.js";
import { buildTransactionMessage, decodeTransaction, type ReadableTransactionVersion, type TransactionReadRpc } from "../../src/transactions.js";
import { checkpointPair } from "../proof-checkpoint.js";
import { key } from "../proof-f2.js";
import { genesis } from "../proof-planning.js";

const lifetime = { blockhash: blockhash(genesis), lastValidBlockHeight: 500n };
const reply = (value: unknown) => ({ send: async () => value });
async function setup(version: ReadableTransactionVersion, format: "F1" | "F2", binary = false, legacyVerifier = false) {
  const signer = await generateKeyPairSigner();
  const payer = version === "legacy" ? signer : await generateKeyPairSigner();
  const [input] = await checkpointPair(binary ? "binary-v1" : "utf8", signer.address);
  const { context, proof, authority, programAddress, profile } = input.claim;
  const claim = legacyVerifier ? { authority, programAddress, proof, claimed: false, verifier: "f1" as const, root: context.expected.root } : input.claim;
  const selected = (await planProofExecution({ ...input, claim, format, mode: "fixed", version: 1 })).selected!;
  const signers = payer === signer ? [payer.keyPair] : [payer.keyPair, signer.keyPair];
  async function encode(instructions: readonly Instruction[]) {
    const message =
      version === "legacy"
        ? setTransactionMessageLifetimeUsingBlockhash(
            lifetime,
            setTransactionMessageFeePayer(payer.address, appendTransactionMessageInstructions(instructions, createTransactionMessage({ version }))),
          )
        : buildTransactionMessage(
            {
              instructions,
              feePayer: payer.address,
              ...(version === 0 ? { version } : { version, computeUnitLimit: 400000, loadedAccountsDataSizeLimit: 8000000 }),
            },
            lifetime,
          );
    const signed = await signTransaction(signers, compileTransaction(message));
    const wire = Buffer.from(getTransactionEncoder().encode(signed)).toString("base64");
    const signature = getSignatureFromTransaction(signed);
    const response = { transaction: [wire, "base64"], slot: 150n, version, meta: { err: null } };
    const methods = { getTransaction: vi.fn(() => reply(response)), getGenesisHash: () => reply(genesis) };
    const rpc = methods as unknown as TransactionReadRpc;
    const options = { expectedGenesisHash: genesis, programAddress, verifier: claim.verifier };
    const archive = { genesisHash: genesis, signature, instructionIndex: 0, context, profile };
    return { options, rpc, signature, methods, response, archive, wire };
  }
  return { ...(await encode(selected.request.instructions)), encode, ix: selected.request.instructions[0], authority, payer: payer.address, proof };
}

describe("signed proof history", () => {
  it.each([
    ["legacy", "F1", false],
    [0, "F2", false],
    [1, "F1", true],
    [1, "F2", true],
  ] as const)("reads %s %s and checks the original root", async (version, format, binary) => {
    const { rpc, signature, options, archive, authority, payer, proof } = await setup(version, format, binary);
    const raw = await readProofTransaction(rpc, signature, options);
    expect(raw).toMatchObject({
      version,
      signature,
      slot: 150n,
      feePayer: payer,
      status: "succeeded",
      claims: [{ format, authority, sponsor: payer === authority ? null : payer, reconstruction: format === "F1" ? "decoded" : "unresolved" }],
    });
    if (format === "F2") expect(raw?.claims[0].complete).toBeUndefined();
    const historical = await readProofTransaction(rpc, signature, { ...options, archives: [archive] });
    expect(historical?.claims[0].reconstruction).toBe("verified");
    expect(encodeCompleteProof(historical!.claims[0].complete!, archive.profile)).toEqual(encodeCompleteProof(proof, archive.profile));
  });

  it("reads the two-account verifier without treating a remaining account as evidence", async () => {
    const { rpc, signature, options } = await setup(0, "F1", false, true);
    const result = await readProofTransaction(rpc, signature, options);
    expect(result?.claims[0]).toMatchObject({ format: "F1", evidence: undefined, reconstruction: "decoded" });
  });

  it("rejects mismatched, mutable or ambiguous F2 snapshots", async () => {
    const { rpc, signature, options, archive } = await setup(1, "F2");
    const { context } = archive;
    const changed = { ...context.records[0], market: new Uint8Array(32).fill(55) };
    for (const override of [
      { genesisHash: key(80) },
      { instructionIndex: 1 },
      { context: { ...context, slot: 151n } },
      { context: { ...context, records: [changed] } },
      { profile: "binary-v1" as const },
    ]) {
      await expect(readProofTransaction(rpc, signature, { ...options, archives: [{ ...archive, ...override }] })).rejects.toMatchObject({
        code: "CONTEXT_MISMATCH",
      });
    }
    await expect(readProofTransaction(rpc, signature, { ...options, archives: [archive, archive] })).rejects.toThrow();
    const pending = readProofTransaction(rpc, signature, { ...options, archives: [archive] });
    archive.context.records.length = 0;
    expect((await pending)?.claims[0].reconstruction).toBe("verified");
  });

  it("reports attempted claims separately when execution failed or metadata is missing", async () => {
    const { methods, signature, rpc, response, options } = await setup(0, "F2");
    const client = { address: options.programAddress, eventsOf: vi.fn(() => ["event"]) };
    for (const meta of [null, { err: "AccountInUse" }]) {
      methods.getTransaction.mockReturnValueOnce(reply({ ...response, meta }));
      expect(await readProofTransaction(rpc, signature, { ...options, client })).toMatchObject({
        status: meta ? "failed" : "unknown",
        claims: [],
        attempts: [{ format: "F2" }],
        events: [],
      });
    }
    expect(client.eventsOf).not.toHaveBeenCalled();
    methods.getTransaction.mockReturnValueOnce(reply(null));
    expect(await readProofTransaction(rpc, signature, options)).toBeNull();
  });

  it("checks signatures, verifier identity, canonical bytes and instruction indexes", async () => {
    const { signature, options, rpc, methods, response, ix, encode, wire } = await setup(1, "F2");
    const altered = Buffer.from(wire, "base64");
    altered[altered.length - 1] ^= 1;
    methods.getTransaction.mockReturnValueOnce(reply({ ...response, transaction: [altered.toString("base64"), "base64"] }));
    await expect(readProofTransaction(rpc, signature, options)).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    const batch = await encode([{ ...ix, programAddress: key(75) }, ix]);
    const result = await readProofTransaction(batch.rpc, batch.signature, { ...options, archives: [{ ...batch.archive, instructionIndex: 1 }] });
    expect(result?.claims).toMatchObject([{ instructionIndex: 1, reconstruction: "verified" }]);
    const malformed = await encode([{ ...ix, data: ix.data!.slice(0, -1) }]);
    await expect(readProofTransaction(malformed.rpc, malformed.signature, options)).rejects.toThrow();
  });

  it("uses generated log and CPI attribution only for the pinned program", async () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    mkdirSync(path.join(root, "target"), { recursive: true });
    const out = mkdtempSync(path.join(root, "target", "proof-events-"));
    try {
      const { signature, options, rpc, response, methods, wire, payer } = await setup(1, "F2");
      const program = options.programAddress;
      const { model } = generate(path.join(root, "examples", "ledgerbook.ts"));
      const file = writeClient(buildIdl(model, program), path.join(out, "ledgerbook.client.ts")).path;
      const { ledgerbook: client, getFiledCodec }: typeof import("../golden/ledgerbook.client.js") = await import(pathToFileURL(file).href);
      const data = { index: 1n, who: payer, amount: 9n, memo: null };
      const event = Buffer.concat([Buffer.of(11, 65, 121, 112, 251, 47, 14, 114), Buffer.from(getFiledCodec().encode(data))]);
      const inner = Buffer.concat([Buffer.of(228, 69, 165, 46, 81, 203, 154, 29), event]);
      const keys = decodeTransaction(wire).accountKeys;
      const instructions = [keys.indexOf(program), keys.indexOf(payer)].map((programIdIndex) => ({ programIdIndex, data: getBase58Decoder().decode(inner) }));
      const log = "Program data: " + event.toString("base64");
      const logMessages = [`Program ${program} invoke [1]`, log, `Program ${payer} invoke [2]`, log, `Program ${payer} success`, `Program ${program} success`];
      methods.getTransaction.mockReturnValueOnce(reply({ ...response, meta: { err: null, logMessages, innerInstructions: [{ instructions }] } }));
      const result = await readProofTransaction(rpc, signature, { ...options, client });
      expect(result?.events).toEqual([
        { name: "Filed", data },
        { name: "Filed", data },
      ]);
      await expect(readProofTransaction(rpc, signature, { ...options, client: { ...client, address: payer } })).rejects.toThrow();
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
