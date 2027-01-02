import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ExecutionError } from "../errors.js";
import type { BusinessOperationId } from "../operation.js";
import type { BusinessOperationBinding } from "../operation-binding.js";

// Group membership must survive a crash after the send marker. A primary
// wraps its original journal bytes. Other members hold only the same pin.
// Plain leases and the v2/v3 table definitions retain their original bytes.
const marker = "group:v1:";
export function groupPrefix(operations: readonly BusinessOperationBinding[]) {
  const primary = operations[0].operationId;
  const members = operations.map((o) => [o.operationId, o.beneficiary]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return (
    marker +
    createHash("sha256")
      .update(JSON.stringify([primary, members]))
      .digest("hex") +
    ":"
  );
}

export function checkGroup(db: DatabaseSync, ids: readonly BusinessOperationId[], primary: BusinessOperationId, prefix: string) {
  const read = db.prepare("SELECT substr(payload,1,?) AS head,length(payload) AS bytes FROM execution_leases WHERE id=?");
  let bound = 0;
  for (const id of ids) {
    const row = read.get(prefix.length || marker.length, id);
    if (row?.bytes == null) continue;
    const head = Buffer.from(row.head as Uint8Array).toString("utf8");
    if (!prefix) {
      if (head === marker) throw new ExecutionError("RECOVERY_REQUIRED", "Reopen the complete operation group");
      continue;
    }
    if (head !== prefix) throw new ExecutionError("RECOVERY_REQUIRED", "Operation already belongs to another execution");
    if ((id === primary) !== Number(row.bytes) > prefix.length) throw new ExecutionError("JOURNAL_CORRUPTED", "Invalid reservation member");
    bound++;
  }
  if (bound !== 0 && bound !== ids.length) throw new ExecutionError("JOURNAL_CORRUPTED", "Incomplete operation group");
  return bound > 0;
}

export function writeGroup(
  db: DatabaseSync,
  ids: readonly BusinessOperationId[],
  primary: BusinessOperationId,
  prefix: string,
  expected: string | null,
  next: string,
) {
  const before = expected === null ? null : Buffer.from(prefix + expected);
  if (db.prepare("UPDATE execution_leases SET payload=? WHERE id=? AND payload IS ?").run(Buffer.from(prefix + next), primary, before).changes !== 1)
    return false;
  if (prefix && before === null) {
    const put = db.prepare("UPDATE execution_leases SET payload=? WHERE id=? AND payload IS NULL");
    for (const id of ids)
      if (id !== primary && put.run(Buffer.from(prefix), id).changes !== 1)
        throw new ExecutionError("RECOVERY_REQUIRED", "Operation group changed during admission");
  }
  return true;
}
