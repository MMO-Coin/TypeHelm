import { hashFields, sha256 } from "./digest.js";
import { staleImport } from "./importCheckpoint.js";
import type { ReconstructionStore } from "./reconstructionStore.js";
import type { VerificationLimits } from "./limits.js";
import { byteView } from "./canonical.js";
import { HistoryError } from "./errors.js";
/** Hash actual stored frame bytes, including their absolute ordinals. */
export async function sealWindow(store: ReconstructionStore, head: string, end: bigint, width: number, limits: VerificationLimits, check: () => void) {
  if (!Number.isSafeInteger(width) || width < 1 || width > limits.maxBatchRecords) throw new HistoryError("INVALID_LIMIT", "Invalid recovery window");
  const start = end > BigInt(width) ? end - BigInt(width) : 0n;
  let digest = await hashFields(["THAI/window/1", head, start, end, width]);
  for (let i = start; i < end; i++) {
    check();
    const frame = await store.readFrame(i, limits.maxRecordBytes);
    if (!frame) staleImport("missingOrdinal");
    const bytes = byteView(frame, "frame");
    if (!bytes.length || bytes.length > limits.maxRecordBytes) staleImport("frameLength");
    digest = await hashFields([digest, i, await sha256(bytes.slice())]);
  }
  check();
  return digest;
}
