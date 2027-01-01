import { computeMerkleRoot, type ArchiveCompression } from "../src/index.js";
import {
  importHistoricalArchive,
  type ReconstructionStore,
  type ImportBatch,
  type ImportControl,
  type ReconstructionSource,
} from "../src/reconstructionApi.js";
import { archive, records, tree } from "./bundle-fixture.js";
export function memory() {
  const frames: Uint8Array[] = [],
    batches: ImportBatch[] = [];
  let published = false;
  const store: ReconstructionStore = {
    load() {
      return batches.length ? { bytes: batches.at(-1)!.bytes, published } : null;
    },
    readFrame(index) {
      return frames[Number(index)] ?? null;
    },
    commit(batch) {
      const last = batches.at(-1)?.checkpoint;
      if (batch.checkpoint.digest === last?.digest) return "duplicate";
      if ((last?.digest ?? null) !== batch.checkpoint.previousDigest || published) return "conflict";
      frames.push(...batch.frames.map((f) => f.slice()));
      batches.push(batch);
      return "committed";
    },
    publish(cp) {
      if (cp.digest !== batches.at(-1)?.checkpoint.digest) return "conflict";
      if (published) return "duplicate";
      published = true;
      return "committed";
    },
  };
  return { store, frames, batches, visible: () => (published ? frames : []) };
}
export async function fixture(codec: ArchiveCompression = "prefix-rle", seekable = true, n = 7) {
  const input = await archive(
    Array.from({ length: n }, (_, i) => i),
    codec,
  );
  const root = await computeMerkleRoot(records.slice(0, n), tree);
  const state = memory();
  const offsets: bigint[] = [];
  const options = { ...tree, limits: { maxBatchRecords: 2 } };
  const source: ReconstructionSource = seekable
    ? {
        seekable: true,
        openPart(_, offset) {
          offsets.push(offset);
          return input.subarray(Number(offset));
        },
      }
    : {
        seekable: false,
        *openPart() {
          offsets.push(0n);
          for (let i = 0; i < input.length; i += 11) yield input.subarray(i, i + 11);
        },
      };
  const run = (control: ImportControl = {}, store = state.store) => importHistoricalArchive(source, root, options, store, control);
  return { ...state, input, root, offsets, options, source, run };
}
