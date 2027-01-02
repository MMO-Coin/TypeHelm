import {
  blockhash,
  compileTransaction,
  generateKeyPairSigner,
  getSignatureFromTransaction,
  getTransactionEncoder,
  signTransaction,
  type Instruction,
} from "@solana/kit";
import { describe, it, expect, vi } from "vitest";
import { planIncrementalProofExecution } from "../../src/proofs/planner.js";
import { reconstructProofSession, type SessionHistoryRpc, type SessionHistoryOptions, type SessionPosition } from "../../src/proofs/session-history.js";
import { buildTransactionMessage } from "../../src/transactions/message.js";
import { checkpointPair } from "../proof-checkpoint.js";
import { key } from "../proof-f2.js";
import { genesis } from "../proof-planning.js";
import { reply } from "../execution-retry.js";

async function fixture() {
  const signer = await generateKeyPairSigner();
  const [input] = await checkpointPair("utf8", signer.address);
  const { authority, programAddress, context, profile } = input.claim;
  const { selected } = await planIncrementalProofExecution(
    { ...input, version: 1 },
    { programAddress, nonce: 7n, expiresAtSlot: 190n, rentLamports: 10000000n, maxRentLamports: 10000000n, maxTransactions: 20, maxSiblingsPerStep: 8 },
  );
  if (!selected) throw new Error("Expected incremental plan");
  const anchor = {
    expectedGenesisHash: genesis,
    session: selected.progress,
    commitment: selected.session,
    programAddress,
    authority,
    funder: authority,
    profile,
    nonce: selected.nonce,
    route: "incremental" as const,
  };
  const steps = [selected.open, ...selected.writes, ...selected.advances, selected.finish].map((s) => s.request.instructions[0]);
  async function encode(instructions: Instruction[]) {
    const message = buildTransactionMessage(
      { version: 1, feePayer: authority, computeUnitLimit: 500000, loadedAccountsDataSizeLimit: 8000000, instructions },
      { blockhash: blockhash(genesis), lastValidBlockHeight: 500n },
    );
    const tx = await signTransaction([signer.keyPair], compileTransaction(message));
    const signature = getSignatureFromTransaction(tx);
    const wire = Buffer.from(getTransactionEncoder().encode(tx));
    const row = { version: 1, slot: 150n, transaction: [wire.toString("base64"), "base64"], meta: { err: null } as unknown };
    const blockHash = key(77);
    const block = { blockhash: blockHash, signatures: [signature] };
    const methods = { getGenesisHash: () => reply(genesis), getTransaction: vi.fn(() => reply(row)), getBlock: vi.fn(() => reply(block)) };
    const rpc = methods as unknown as SessionHistoryRpc;
    const positions: SessionPosition[] = instructions.map((_, instructionIndex) => ({
      signature,
      instructionIndex,
      transactionIndex: 0,
      slot: 150n,
      blockHash,
    }));
    const archives = positions.map(({ instructionIndex }) => ({ instructionIndex, genesisHash: genesis, signature, context, profile }));
    const read = (options: SessionHistoryOptions = {}) => reconstructProofSession(rpc, anchor, positions, { archives, ...options });
    return { row, wire, methods, positions, archives, block, rpc, read };
  }
  return { ...(await encode(steps)), anchor, steps, encode };
}

describe("multi-instruction proof history", () => {
  it("checks finalized inclusion once for all instruction indexes in one transaction", async () => {
    const { methods, read } = await fixture();
    expect((await read()).status).toBe("verified");
    expect(methods.getTransaction).toHaveBeenCalledTimes(1);
    expect(methods.getTransaction).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ commitment: "finalized", maxSupportedTransactionVersion: 1 }),
    );
    expect(methods.getBlock).toHaveBeenCalledTimes(1);
  });
  it("does not sort reversed or duplicate positions into a valid session", async () => {
    const { positions, rpc, anchor, methods } = await fixture();
    for (const index of [1, 3]) {
      const refs = [...positions];
      refs[2] = refs[index];
      expect((await reconstructProofSession(rpc, anchor, refs)).status).toBe("invalid");
    }
    expect(methods.getTransaction).not.toHaveBeenCalled();
  });
  it("requires all session operations inside the same signed transaction", async () => {
    const { positions, rpc, anchor, archives } = await fixture();
    const partial = positions.filter((_, i) => i !== 1);
    expect((await reconstructProofSession(rpc, anchor, partial, { archives })).status).toBe("unresolved");
  });
  it("keeps missing path segments unresolved and rejects signed advances with inconsistent commitments", async () => {
    const { steps, encode } = await fixture();
    expect((await (await encode(steps.filter((_, i) => i !== 3))).read()).status).toBe("unresolved");
    const bad = structuredClone(steps);
    Reflect.set(bad[2].data!, 48, bad[2].data![48] ^ 1);
    expect((await (await encode(bad)).read()).status).toBe("invalid");
    const reversed = [...steps];
    [reversed[2], reversed[3]] = [reversed[3], reversed[2]];
    expect((await (await encode(reversed)).read()).status).toBe("invalid");
  });
  it("rejects a later account snapshot, ambiguous archive and a different market", async () => {
    const { read, archives } = await fixture();
    const later = structuredClone(archives);
    later[0].context = { ...later[0].context, slot: 151n };
    expect((await read({ archives: later })).status).toBe("invalid");
    expect((await read({ archives: [archives[0], ...archives.slice(0, -1)] })).status).toBe("invalid");
    const foreign = structuredClone(archives);
    Reflect.set(foreign[0].context.records[0].market, 0, foreign[0].context.records[0].market[0] ^ 1);
    expect((await read({ archives: foreign })).status).toBe("invalid");
  });
  it("rejects a failed transaction, wrong payer identity or corrupted signature, preserving absent outcomes", async () => {
    const { read, row, anchor, rpc, positions, wire } = await fixture();
    expect((await reconstructProofSession(rpc, { ...anchor, funder: key(10) }, positions)).status).toBe("invalid");
    row.meta = null;
    expect((await read()).status).toBe("unresolved");
    row.meta = { err: { InstructionError: [0, "InvalidArgument"] } };
    expect((await read()).status).toBe("invalid");
    row.meta = { err: null };
    wire[2] ^= 1;
    row.transaction[0] = wire.toString("base64");
    expect((await read()).status).toBe("invalid");
  });
  it("distinguishes disputed block positions from unavailable history", async () => {
    const { read, methods, block } = await fixture();
    block.blockhash = key(88);
    expect((await read()).status).toBe("disputed");
    methods.getBlock.mockImplementation(() => {
      throw new Error("offline");
    });
    expect((await read()).status).toBe("unresolved");
  });
  it("accepts a verified SDK adapter only for the exact finalized program scope and signed record", async () => {
    const { rpc, anchor, positions, read, wire } = await fixture();
    Reflect.deleteProperty(rpc, "getBlock");
    expect((await read()).status).toBe("unresolved");
    const scope = { genesisHash: genesis, programId: anchor.programAddress, commitment: "finalized", startSlot: 150n, endSlotExclusive: 151n };
    const verdict = {
      policy: { scope },
      structure: "valid",
      identity: "matched",
      signature: "valid",
      inclusion: "verified",
      execution: "successful",
      dependency: "ready",
      sourceAgreement: "agreed",
    };
    const verifyRecord = vi.fn<NonNullable<SessionHistoryOptions["verifyRecord"]>>(async () => verdict);
    expect((await read({ verifyRecord })).status).toBe("verified");
    expect(verifyRecord).toHaveBeenCalledTimes(positions.length);
    const record = verifyRecord.mock.calls[2][0];
    expect(record.identity).toMatchObject({
      slot: 150n,
      instructionPath: [2],
      transactionIndex: 0,
      transactionId: { scheme: "ed25519", transactionVersion: 1 },
    });
    expect(Buffer.from(record.transactionBytes)).toEqual(wire);
    verdict.sourceAgreement = "disputed";
    expect((await read({ verifyRecord })).status).toBe("disputed");
    verdict.sourceAgreement = "insufficient";
    expect((await read({ verifyRecord })).status).toBe("unresolved");
    scope.programId = key(70);
    expect((await read({ verifyRecord })).status).toBe("invalid");
    verifyRecord.mockRejectedValueOnce({ code: "CONFLICTING_EVIDENCE" });
    expect((await read({ verifyRecord })).status).toBe("disputed");
  });
  it("copies the evidence before awaiting providers and propagates cancellation", async () => {
    const { positions, archives, read } = await fixture();
    const pending = read();
    positions.reverse();
    archives.length = 0;
    expect((await pending).status).toBe("verified");
    const controller = new AbortController();
    controller.abort();
    await expect(read({ abortSignal: controller.signal })).rejects.toThrow();
  });
});
