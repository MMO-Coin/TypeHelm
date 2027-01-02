import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { inheritFence } from "../fencing.js";
import type { BusinessOperationId } from "../operation.js";
import { ExecutionError } from "../errors.js";
import { readBinding, type OperationStore } from "../operation-store.js";
import { digest, seal, validDigest } from "./inspect.js";
import { migrationReport } from "./report.js";
import type { ExecutionMigration } from "./types.js";

/** The digest must come from the reviewed report, outside the migration file. */
export function readExecutionMigration(path: string, expectedDigest: string): ExecutionMigration {
  const stat = lstatSync(path);
  if (!validDigest(expectedDigest) || !stat.isFile() || stat.size > 16 * 1024 * 1024) throw Error("Invalid migration file");
  const bytes = readFileSync(path, "utf8");
  if (digest(bytes) !== expectedDigest) throw Error("Migration digest mismatch");
  const plan: ExecutionMigration = JSON.parse(bytes);
  if (plan.schema !== 1 || !validDigest(plan.sourceDigest) || !Array.isArray(plan.entries)) throw Error("Invalid migration schema");
  return seal(plan.sourceDigest, plan.entries);
}

/** Atomic create-only publication. A lost acknowledgement can only reopen identical bytes. */
export function applyExecutionMigration(plan: ExecutionMigration, path: string, expectedDigest: string) {
  const report = migrationReport(plan);
  if (report.digest !== expectedDigest) throw Error("Migration review changed");
  const temp = path + "." + randomUUID() + ".pending";
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(plan));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      readExecutionMigration(path, expectedDigest);
      return { ...report, created: false };
    }
    if (process.platform !== "win32") {
      const directory = openSync(dirname(path), "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    }
    return { ...report, created: true };
  } finally {
    unlinkSync(temp);
  }
}

export function migrationAdmission(path: string, expectedDigest: string, review: readonly BusinessOperationId[] = []) {
  const { entries } = readExecutionMigration(path, expectedDigest);
  const blocked = new Set<BusinessOperationId>();
  const fresh = new Map<BusinessOperationId, string>();
  const allowed = new Set(review);
  const unmapped = entries.some((e) => !e.operationId);
  for (const { operationId, decision, beneficiary } of entries) {
    if (!operationId) continue;
    if (beneficiary && allowed.has(operationId) && (decision === "approve-again" || decision === "rebuild")) fresh.set(operationId, beneficiary);
    else blocked.add(operationId);
  }
  function check(id: BusinessOperationId, beneficiary?: string) {
    if (unmapped || blocked.has(id)) throw new ExecutionError("RECOVERY_REQUIRED", "Legacy execution held for reconciliation");
    if (beneficiary !== undefined && fresh.has(id) && beneficiary !== fresh.get(id))
      throw new ExecutionError("EXECUTION_ID_MISMATCH", "Legacy beneficiary changed");
  }
  return { check, fresh };
}

/** Install before opening any operation journal. Fresh review only permits a
 * new coordinator flow. It never restores approvals or signed bytes. */
export function openMigratedOperationStore(
  store: OperationStore,
  path: string,
  expectedDigest: string,
  review: readonly BusinessOperationId[] = [],
): OperationStore {
  const { check, fresh } = migrationAdmission(path, expectedDigest, review);
  async function checkRecipient(id: BusinessOperationId, raw: string | null) {
    if (raw === null || !fresh.has(id)) return;
    const bound = await readBinding({ ...store, read: async () => raw }, id);
    if (bound?.binding.beneficiary !== fresh.get(id)) throw new ExecutionError("EXECUTION_ID_MISMATCH", "Legacy beneficiary changed");
  }
  const guarded: OperationStore = {
    async read(id) {
      check(id);
      const raw = await store.read(id);
      await checkRecipient(id, raw);
      return raw;
    },
    async compareAndSwap(id, expected, next) {
      check(id);
      await checkRecipient(id, expected);
      await checkRecipient(id, next);
      return store.compareAndSwap(id, expected, next);
    },
    close() {
      store.close();
    },
  };
  inheritFence(guarded, store);
  return Object.freeze(guarded);
}
