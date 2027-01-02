import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it, expect, expectTypeOf } from "vitest";
import * as sdk from "@typehelm/cli/execution";
import { decodeProof, ProofFormatError } from "@typehelm/cli/proofs";
import { getTransactionLimits, TransactionCompatibilityError } from "@typehelm/cli/transactions";
import {
  checkProductionFiles,
  checkProductionPackage,
  checkExecutionRuntime,
  checkProductionDeclarations,
  checkProductionBaseline,
  journalSamples,
} from "../../scripts/check-production-baseline.ts";

const root = new URL("../../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
const sample = (label: string) => journalSamples.find((row) => row.label === label)!;
async function open(label: string, raw = sample(label).raw) {
  const storage = sdk.createMemoryStorage();
  const { executionId } = sample(label);
  await storage.compareAndSwap(executionId, null, raw);
  return { executionId, storage, journal: sdk.createExecutionJournal(storage) };
}

describe("P2.14 compatibility", () => {
  it("checks the candidate against the archived SDK and all restart actions", async () => {
    await checkProductionBaseline();
    expect(new Set(journalSamples.map((r) => r.status)).size).toBe(16);
    expectTypeOf<sdk.ExecutionCoordinator["executionId"]>().toEqualTypeOf<sdk.ExecutionId>();
    expectTypeOf<sdk.ExecutionAttempt["version"]>().toEqualTypeOf<0 | 1>();
  }, 30000);

  it.each(["execution/baseline", "execution/mmo-layouts", "production/journal-v1", "production/execution-api"])(
    "detects a single-bit change in %s without modifying files",
    (name) => {
      expect(() =>
        checkProductionFiles((path) => {
          const bytes = readFileSync(new URL(path, root));
          if (path === "test/fixtures/" + name + ".json") bytes[0] ^= 1;
          return bytes;
        }),
      ).toThrow("P2.14 fixture changed");
    },
  );

  it("rejects removed entry points, changed dependencies and missing runtime exports", () => {
    const exports = { ...pkg.exports };
    delete exports["./execution"];
    expect(() => checkProductionPackage({ ...pkg, exports })).toThrow("Changed package export: ./execution");
    expect(() => checkProductionPackage({ ...pkg, dependencies: { ...pkg.dependencies, extra: "1" } })).toThrow("dependencies");
    expect(() => checkProductionPackage({ ...pkg, peerDependenciesMeta: {} })).toThrow("peerDependenciesMeta");
    const values: Record<string, unknown> = { ...sdk };
    delete values.resumeProofExecution;
    expect(() => checkExecutionRuntime(values)).toThrow("resumeProofExecution");
    expect(() => checkExecutionRuntime({ ...sdk, createMemoryStorage: {} })).toThrow("createMemoryStorage");
    checkExecutionRuntime({ ...sdk, additional: 1 });
  });

  it("detects a changed declaration even when its public name still exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "typehelm-p214-"));
    try {
      writeFileSync(join(dir, "execution.d.ts"), "export type ApproveProofStep = () => void;");
      expect(() => checkProductionDeclarations(pathToFileURL(dir + "/"))).toThrow("Changed declaration: execution/ApproveProofStep");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retains v0 defaults and typed packet and proof errors", () => {
    expect(getTransactionLimits().version).toBe(0);
    for (const [version, ceiling] of [
      [0, 1232],
      [1, 4096],
    ] as const) {
      const invalid = () => getTransactionLimits(version, ceiling + 1);
      expect(invalid).toThrow(TransactionCompatibilityError);
      expect(invalid).toThrow(expect.objectContaining({ code: "INVALID_TRANSACTION_LIMIT" }));
    }
    for (const format of ["F1", "F2"] as const) {
      const short = () => decodeProof(format, new Uint8Array());
      expect(short).toThrow(ProofFormatError);
      expect(short).toThrow(expect.objectContaining({ code: "INVALID_PROOF_LENGTH" }));
    }
  });

  it("restores a previous proof step and preserves integers above the safe number range", async () => {
    const { journal, executionId } = await open("proof-write");
    const restored = await journal.recover(executionId);
    expect(restored?.entry.state).toMatchObject({ step: "write", version: 1, stepIndex: 1 });
    expect(restored?.entry.proof?.completed).toMatchObject([{ version: 1, slot: 9007199254740994n, outcome: "succeeded" }]);
    journal.close();
  });

  it("does not turn a recovered signature into permission to send", async () => {
    const { journal, executionId, storage } = await open("signed");
    const handle = (await journal.recover(executionId))!;
    expect(handle.action).toBe("fresh-approval");
    await expect(handle.append({ ...handle.entry.state, status: "submitting" })).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    expect(await storage.read(executionId)).toBe(sample("signed").raw);
    journal.close();
  });

  it("continues an old unresolved row, rejects stale writes and reopens without losing evidence", async () => {
    const { journal, executionId, storage } = await open("unknown");
    const current = (await journal.recover(executionId))!;
    const stale = (await journal.recover(executionId))!;
    expect(current.entry.state.preparation?.verificationSlot).toBe(9007199254740993n);
    await current.append({ ...current.entry.state, status: "reconciling" });
    await expect(stale.append({ ...stale.entry.state, status: "reconciling" })).rejects.toMatchObject({ code: "EXECUTION_ALREADY_ACTIVE" });
    journal.close();
    const next = sdk.createExecutionJournal(storage);
    const restored = (await next.recover(executionId))!;
    expect(restored.entry.state.signature).toEqual(stale.entry.state.signature);
    expect(restored.entry.state.revision).toBe(sample("unknown").revision + 1);
    expect(restored.entry.state.status).toBe("reconciling");
    expect(restored.action).toBe("reconcile");
    next.close();
  });

  it.each(["checksum", "schema"])("preserves unreadable rows when the %s is invalid", async (reason) => {
    const raw = sample("unknown").raw;
    const body = raw.slice(65).replace('"schema":1', '"schema":2');
    const invalid = reason === "checksum" ? (raw[0] === "0" ? "1" : "0") + raw.slice(1) : createHash("sha256").update(body).digest("hex") + ":" + body;
    const { journal, executionId, storage } = await open("unknown", invalid);
    await expect(journal.recover(executionId)).rejects.toMatchObject({ code: "JOURNAL_CORRUPTED" });
    await expect(journal.prune()).rejects.toMatchObject({ code: "JOURNAL_CORRUPTED" });
    expect(await storage.read(executionId)).toBe(invalid);
    journal.close();
  });
});
