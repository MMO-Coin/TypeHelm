import { sealWindow } from "./archiveChunkIndex.js";
import { decodeImportCheckpoint, staleImport } from "./importCheckpoint.js";
import type { ReconstructionStore } from "./reconstructionStore.js";
import { resolveVerificationLimits, type VerificationLimits } from "./limits.js";
export interface ImmutableWindow {
  readonly checkpointDigest: string;
  readonly windowDigest: string;
  readonly records: number;
}
/** Retain the returned seal independently immediately after a trusted commit.
 * Only for immutable, seekable source and immutable committed storage. */
export async function sealImportWindow(
  store: ReconstructionStore,
  checkpointDigest: string,
  records: number,
  verificationLimits?: Partial<VerificationLimits>,
): Promise<ImmutableWindow> {
  const limits = resolveVerificationLimits(verificationLimits);
  const head = await store.load(limits.maxCheckpointBytes);
  if (!head) staleImport("missingHead");
  const cp = await decodeImportCheckpoint(head.bytes, limits);
  if (cp.digest !== checkpointDigest || !cp.nextRecordOrdinal) staleImport("checkpointDigest");
  const windowDigest = await sealWindow(store, cp.digest, cp.nextRecordOrdinal, records, limits, () => {});
  const after = await store.load(limits.maxCheckpointBytes);
  if (!after || (await decodeImportCheckpoint(after.bytes, limits)).digest !== checkpointDigest) staleImport("changedHead");
  return Object.freeze({ checkpointDigest, records, windowDigest });
}
