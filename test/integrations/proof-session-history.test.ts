import { type Signature } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { createExecutionCoordinator } from "../../src/execution/coordinator.js";
import { exportExecutionEvidence, importExecutionEvidence } from "../../src/execution/export.js";
import { readProofTransaction, type ProofArchive } from "../../src/proofs/history.js";
import { planHybridProofExecution } from "../../src/proofs/planner.js";
import { reconstructProofSession, type SessionPosition, type SessionHistoryRpc } from "../../src/proofs/session-history.js";
import { proofExecutionHarness } from "../proof-execution.js";
import { key } from "../proof-f2.js";
import { reply } from "../execution-retry.js";

describe("closed proof session reconstruction in LiteSVM", () => {
  const { setup, deployment } = proofExecutionHarness();
  it.each([
    [0, "temporary"],
    [1, "incremental"],
  ] as const)("reconstructs a sponsored v%i %s after closure using finalized history alone", async (version, route) => {
    const { config, approve, claimed } = await setup(version, route, true);
    const { rpc, request } = config;
    const { claim } = request;
    if (claim.verifier !== "evidence") throw new Error("Expected evidence");
    const { selected } = await planHybridProofExecution(request, config.sponsorship);
    if (selected?.route !== "temporary" && selected?.route !== "incremental") throw new Error("Expected session");
    const commitment = selected.route === "temporary" ? selected.plan.digest : selected.plan.session;
    const blockHash = key(70);
    const signatures: Signature[] = [];
    const send = rpc.sendTransaction!.bind(rpc);
    Reflect.set(rpc, "sendTransaction", (...args: Parameters<typeof send>) => ({
      send: async () => {
        const signature = await send(...args).send();
        signatures.push(signature);
        return signature;
      },
    }));
    const c = await createExecutionCoordinator(config);
    expect(await c.execute(approve)).toBe("completed");
    expect(claimed()).toBe(true);
    expect(deployment().svm.getAccount(c.sessionAddress!).exists).toBe(false);
    const { hints } = importExecutionEvidence(exportExecutionEvidence(await config.journal.list(), "jsonl"), "jsonl");
    expect(hints.map((h) => h.signature)).toEqual(signatures);
    const anchor = {
      expectedGenesisHash: request.expectedGenesisHash,
      programAddress: claim.programAddress,
      authority: claim.authority,
      funder: request.feePayer,
      session: c.sessionAddress!,
      route,
      nonce: selected.plan.nonce,
      commitment,
      profile: claim.profile,
    };
    const positions: SessionPosition[] = hints.map((h) => ({
      signature: h.signature!,
      slot: h.slot!,
      blockHash,
      transactionIndex: signatures.indexOf(h.signature!),
      instructionIndex: 0,
    }));
    const archives: ProofArchive[] = positions.map((p) => ({
      genesisHash: request.expectedGenesisHash,
      signature: p.signature,
      instructionIndex: p.instructionIndex,
      context: claim.context,
      profile: claim.profile,
    }));
    const block = vi.fn(() => reply({ blockhash: blockHash, signatures }));
    const history = { getGenesisHash: rpc.getGenesisHash, getTransaction: rpc.getTransaction, getBlock: block } as unknown as SessionHistoryRpc;
    const legacy = await readProofTransaction(history, signatures.at(-1)!, {
      expectedGenesisHash: request.expectedGenesisHash,
      programAddress: claim.programAddress,
      verifier: "evidence",
    });
    expect(legacy?.claims[0]).toMatchObject({ route, reconstruction: "unresolved" });
    const result = await reconstructProofSession(history, anchor, positions, { archives });
    expect(result).toMatchObject({ status: "verified", expiresAtSlot: 190n });
    if (result.status !== "verified") throw new Error("Missing proof");
    expect(Buffer.from(result.complete.metadata)).toEqual(Buffer.from(claim.proof.metadata));
    expect(result.complete.siblings.map((s) => Buffer.from(s))).toEqual(claim.proof.siblings.map((s) => Buffer.from(s)));
    expect(block).toHaveBeenCalledTimes(1);
    expect(block).toHaveBeenCalledWith(150n, expect.objectContaining({ commitment: "finalized", transactionDetails: "signatures" }));
    const withoutWrite = positions.filter((_, i) => i !== 1);
    expect((await reconstructProofSession(history, anchor, withoutWrite, { archives: archives.filter((_, i) => i !== 1) })).status).toBe("unresolved");
    expect((await reconstructProofSession(history, { ...anchor, nonce: 43n }, positions, { archives })).status).toBe("invalid");
    expect((await reconstructProofSession(history, anchor, positions, { archives: archives.slice(0, -1) })).status).toBe("unresolved");
    expect((await reconstructProofSession(history, anchor, positions)).status).toBe(route === "temporary" ? "decoded" : "unresolved");
  });
});
