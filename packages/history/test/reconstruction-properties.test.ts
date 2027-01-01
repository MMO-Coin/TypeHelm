import { expect, it } from "vitest";
import { encodeHistoricalRecord } from "../src/index.js";
import {
  importArchiveBundle,
  reconstructGlobalMerkle,
  exportReconstructionReceipt,
  encodeReconstructionReceipt,
  verifyReconstructionReceipt,
} from "../src/reconstructionApi.js";
import { bundle, path, records, tree } from "./bundle-fixture.js";
import { manifest } from "./coverage-fixture.js";
import { fixture as pages } from "./page-fixture.js";
import { coordinated } from "./global-merkle-fixture.js";
import { memory } from "./import-fixture.js";

function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
}

it.each(Array.from({ length: 16 }, (_, i) => i + 1))(
  "agrees with a fresh single partition across split, chunk and resume boundaries (seed %i)",
  async (seed) => {
    const pick = random(seed);
    const ids = records.map((_, i) => i).filter((i) => seed % 2 === 0 || i === 0 || i === 7 || pick(3) !== 0);
    const groups: number[][] = [];
    for (const i of ids) {
      if (!groups.length || pick(3) === 0) groups.push([]);
      groups.at(-1)!.push(i);
    }
    const paged = seed % 4 < 2;
    const b = await bundle(
      groups.map(() => (pick(2) ? "prefix-rle" : "none")),
      paged,
      groups,
    );
    const source = {
      ...b.source,
      *openPart(i: number) {
        const data = b.files.get(path(i))!;
        for (let start = 0; start < data.length;) {
          const end = start + 1 + pick(97);
          yield data.subarray(start, end);
          start = end;
        }
      },
    };
    const ref = await coordinated({ records, ids, count: 1, order: "forward" });
    const f = await coordinated({ records, ids, count: 2 + pick(9), batchSize: 1 + pick(4), order: pick(2) ? "even" : "reverse" });
    try {
      const pins = { ...b.options, policy: f.pins.policy, verificationLimits: { maxBatchRecords: 1 + pick(4) } };
      const state = memory();
      let digest: string | null = null;
      for (let step = 0; step <= ids.length; step++) {
        const run = await importArchiveBundle(source, pins, state.store, { expectedDigest: digest, maxBatches: 1 + pick(2) });
        if (run.status === "published") break;
        expect(state.visible()).toEqual([]);
        expect(run.checkpoint.digest).not.toBe(digest);
        digest = run.checkpoint.digest;
      }
      expect(state.visible()).toEqual(ids.map((i) => encodeHistoricalRecord(records[i]!)));
      const coverage = paged ? (await (await pages(manifest(records), { pageSize: 2 })).open()).coverage : tree.coverage;
      const { progressDigest, partitions } = f.source;
      const local = { coverage, archive: state.store, progressDigest, partitions };
      const rebuilt = await reconstructGlobalMerkle(local, pins);
      const reference = await reconstructGlobalMerkle(ref.source, ref.pins);
      expect(rebuilt).toMatchObject({
        root: reference.root,
        status: reference.status,
        readyRecords: BigInt(ids.length),
        missingRecords: BigInt(records.length - ids.length),
      });
      const receipt = await exportReconstructionReceipt(local, pins, { observerRef: "randomized", evidenceRef: "seed:" + seed });
      const verified = await verifyReconstructionReceipt(await encodeReconstructionReceipt(receipt), pins, {
        coverage,
        archive: state.store,
        partitions: ref.source.partitions,
        progressDigest: ref.source.progressDigest,
      });
      expect(verified.localSummary.root).toEqual(reference.root);
      expect(verified.status).toBe("matched");
    } finally {
      f.c.close();
      ref.c.close();
    }
  },
);
