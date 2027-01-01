import { isDigest } from "./frontier.js";
import { sealWindow } from "./archiveChunkIndex.js";
import { staleImport, type ImportCheckpoint } from "./importCheckpoint.js";
import type { ImmutableWindow } from "./importProgress.js";
import type { ReconstructionStore } from "./reconstructionStore.js";
import type { VerificationLimits } from "./limits.js";
import { readKey } from "./manifest.js";
import type { ArchiveSeed } from "./archive.js";
export async function immutableSeed(
  pin: ImmutableWindow,
  store: ReconstructionStore,
  cp: ImportCheckpoint | null,
  seekable: boolean,
  limits: VerificationLimits,
  check: () => void,
): Promise<ArchiveSeed> {
  if (!seekable || !cp?.lastIdentity || !cp.partRecordCount || pin.checkpointDigest !== cp.digest || !isDigest(pin.windowDigest)) staleImport("resumeBinding");
  if ((await sealWindow(store, cp.digest, cp.nextRecordOrdinal, pin.records, limits, check)) !== pin.windowDigest) staleImport("windowDigest");
  const prefix = new Uint8Array(cp.previousFramePrefix.length / 2);
  for (let i = 0; i < prefix.length; i++) prefix[i] = parseInt(cp.previousFramePrefix.slice(2 * i, 2 * i + 2), 16);
  return {
    compression: cp.compression,
    offset: cp.nextByteOffset,
    decoded: cp.decodedBytes,
    prefix,
    last: readKey(cp.lastIdentity, { limits, bytes: 0 }),
    snapshot: cp.merkleFrontier,
  };
}
