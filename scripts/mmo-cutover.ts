import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Address, Signature } from "@solana/kit";
import { bindBusinessOperation, type BusinessOperationBinding } from "@typehelm/cli/execution";
import { applyExecutionMigration, migrationReport, readExecutionMigration, type ExecutionMigration } from "@typehelm/cli/execution/node";

export type Mode = "legacy" | "shadow" | "candidate" | "adopted" | "reconcile-only" | "disabled";
type Writer = "legacy" | "sdk";
export const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const fingerprint = (path: string) => digest(readFileSync(path));
export type Review = {
  readonly snapshot: string;
  readonly inventory: string;
  readonly installation: string;
  readonly authority: Address;
  readonly generation: bigint;
  readonly binding: BusinessOperationBinding;
  readonly migration: string;
};
export const modes: Record<Mode, Writer | null> = {
  legacy: "legacy",
  shadow: "legacy",
  candidate: "sdk",
  adopted: "sdk",
  "reconcile-only": null,
  disabled: null,
};
const edges: Record<Mode, Mode[]> = {
  legacy: ["shadow", "disabled", "reconcile-only"],
  shadow: ["legacy", "disabled", "reconcile-only"],
  disabled: ["candidate", "reconcile-only"],
  candidate: ["adopted", "reconcile-only", "disabled"],
  adopted: ["reconcile-only", "disabled"],
  "reconcile-only": ["disabled", "legacy"],
};
export function reviewDigest(r: Review) {
  const b = r.binding;
  return digest(
    JSON.stringify([
      r.snapshot,
      r.inventory,
      r.installation,
      r.authority,
      String(r.generation),
      b.operationId,
      b.genesisHash,
      b.programAddress,
      b.scope,
      b.subject,
      b.action,
      String(b.nonce),
      b.beneficiary,
      r.migration,
    ]),
  );
}

/** One reviewed obligation per rehearsal. Every lane must enter the same durable gate.
 * A dispatch consumes its slot before handing anything to the network. */
export function openCutover(path: string, input: Review, create = false) {
  const review = structuredClone(input);
  if (typeof review.generation !== "bigint" || review.generation < 0n || review.generation >= 1n << 64n) throw Error("Invalid authority generation");
  if (!create && !existsSync(path)) throw Error("Missing cutover database");
  const pin = reviewDigest(review);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000");
    if (create) {
      db.exec(
        "CREATE TABLE control(id INTEGER PRIMARY KEY CHECK(id=1), pin TEXT NOT NULL, mode TEXT NOT NULL, epoch INTEGER NOT NULL, published INTEGER NOT NULL, busy INTEGER NOT NULL, writer TEXT, signature TEXT, receipt TEXT) STRICT",
      );
      db.prepare("INSERT INTO control VALUES(1,?,'legacy',0,0,0,NULL,NULL,NULL)").run(pin);
    }
    function read() {
      const row = db.prepare("SELECT * FROM control WHERE id=1").get() as
        | {
            pin: string;
            mode: Mode;
            epoch: number;
            published: number;
            busy: number;
            writer: Writer | null;
            signature: Signature | null;
            receipt: string | null;
          }
        | undefined;
      if (!row || row.pin !== pin || !Object.hasOwn(modes, row.mode)) throw Error("Cutover review mismatch");
      return row;
    }
    read();
    function change(sql: string, ...args: (number | string)[]) {
      if (db.prepare(sql).run(...args).changes !== 1) throw Error("Stale, busy or previously dispatched operation");
    }
    function validate(plan: ExecutionMigration) {
      if (plan.sourceDigest !== review.inventory) throw Error("Wrong inventory for imported operations");
      const matches = plan.entries.filter((r) => r.operationId === review.binding.operationId);
      if (
        plan.entries.some((r) => !r.operationId || r.decision === "disputed" || r.decision === "quarantined") ||
        matches.length !== 1 ||
        matches[0].beneficiary !== review.binding.beneficiary ||
        !["approve-again", "rebuild"].includes(matches[0].decision)
      )
        throw Error("No uniquely reviewed unsent request");
      return plan;
    }
    function inspectPlan(file: string) {
      return validate(readExecutionMigration(file, review.migration));
    }
    function publish(plan: ExecutionMigration, file: string, currentSnapshot: string, currentInstallation: string) {
      const row = read();
      if (
        row.mode !== "disabled" ||
        row.busy ||
        currentSnapshot !== review.snapshot ||
        currentInstallation !== review.installation ||
        migrationReport(plan).digest !== review.migration
      )
        throw Error("Recheck paused snapshot and installation");
      applyExecutionMigration(validate(plan), file, review.migration);
      inspectPlan(file);
      change("UPDATE control SET published=1 WHERE id=1 AND epoch=? AND busy=0", row.epoch);
    }
    function switchMode(next: Mode, settings?: { file: string; explicit?: boolean }) {
      const row = read();
      if (!edges[row.mode].includes(next)) throw Error("Invalid cutover transition");
      if (next === "candidate" || next === "adopted") {
        if (!settings || !row.published || row.writer || (next === "adopted" && settings.explicit !== true))
          throw Error("Explicit activation of a reviewed import required");
        inspectPlan(settings.file);
      }
      if (next === "legacy" && row.writer && !row.receipt) throw Error("Unresolved dispatch");
      change("UPDATE control SET mode=?,epoch=epoch+1 WHERE id=1 AND epoch=? AND busy=0", next, row.epoch);
    }
    function ticket(writer: Writer) {
      const row = read();
      if (modes[row.mode] !== writer || row.writer) throw Error("Dispatch disabled or already consumed");
      return { writer, epoch: row.epoch, mode: row.mode };
    }
    async function dispatch<T>(
      permit: ReturnType<typeof ticket>,
      operation: BusinessOperationBinding,
      authority: Address,
      generation: bigint,
      send: () => Promise<T>,
    ) {
      const { writer, epoch, mode } = permit;
      if (
        !Object.hasOwn(modes, mode) ||
        !writer ||
        modes[mode] !== writer ||
        authority !== review.authority ||
        generation !== review.generation ||
        operation.operationId !== review.binding.operationId
      )
        throw Error("Wrong writer or authority generation");
      await bindBusinessOperation(operation, review.binding);
      change("UPDATE control SET busy=1,writer=? WHERE id=1 AND mode=? AND epoch=? AND busy=0 AND writer IS NULL", writer, mode, epoch);
      try {
        return await send();
      } finally {
        change("UPDATE control SET busy=0 WHERE id=1 AND epoch=? AND busy=1", epoch);
      }
    }
    function recordSignature(signature: Signature) {
      change("UPDATE control SET signature=? WHERE id=1 AND busy=1 AND writer IS NOT NULL AND signature IS NULL", signature);
    }
    function settled(signature: Signature, receipt: string) {
      if (!/^[a-f0-9]{64}$/.test(receipt)) throw Error("Invalid receipt digest");
      change(
        "UPDATE control SET receipt=? WHERE id=1 AND busy=0 AND signature=? AND receipt IS NULL AND mode IN ('candidate','adopted','reconcile-only')",
        receipt,
        signature,
      );
    }
    return { read, publish, switchMode, ticket, dispatch, recordSignature, settled, inspectPlan, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
