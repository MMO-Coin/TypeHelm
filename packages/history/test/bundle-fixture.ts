import { computeMerkleRoot, createVerificationPolicy, encodeHistoricalArchive, resolveExpectedCoverage, type ArchiveCompression } from "../src/index.js";
import {
  createArchiveCatalog,
  encodeCoverageManifest,
  writePagedManifest,
  type ArchiveBundleSource,
  type ReconstructionOptions,
} from "../src/reconstructionApi.js";
import { manifest, row, scope } from "./coverage-fixture.js";

export const records = Array.from({ length: 8 }, (_, i) => row(i));
const snapshot = manifest(records);
const coverage = resolveExpectedCoverage(snapshot, () => true);
export const tree = { coverage, scope, treeId: "portable" };
export const path = (n: number) => "archives/part-" + String(n + 1).padStart(6, "0") + ".thar";

export async function archive(ids: number[], compression: ArchiveCompression = "none") {
  const chunks: Uint8Array[] = [];
  for await (const chunk of encodeHistoricalArchive(
    ids.map((i) => records[i]!),
    { ...tree, compression },
  ))
    chunks.push(chunk);
  return Buffer.concat(chunks);
}

export async function bundle(
  codecs: ArchiveCompression[] = ["none", "prefix-rle"],
  paged = false,
  groups: number[][] = codecs.map((_, i) => [i * 2, i * 2 + 1]),
) {
  const files = new Map<string, Uint8Array>();
  if (paged) {
    const output = await writePagedManifest(
      snapshot,
      (key, data) => {
        files.set("indexes/" + key + ".json", data);
      },
      { pageSize: 2 },
    );
    files.set("indexes/index.json", output.index);
  } else files.set("manifest.json", encodeCoverageManifest(snapshot));
  for (const [i, codec] of codecs.entries()) files.set(path(i), await archive(groups[i]!, codec));
  const opened: number[] = [];
  const source = {
    seekable: false,
    readFile(key: string) {
      return files.get(key) ?? null;
    },
    *openPart(n: number) {
      opened.push(n);
      const data = files.get(path(n));
      if (!data) return;
      for (let i = 0; i < data.length; i += 17) yield data.subarray(i, i + 17);
    },
  } satisfies ArchiveBundleSource;
  const settings = { manifestKind: paged ? ("paged" as const) : ("inline" as const), partCount: groups.length, treeId: tree.treeId };
  const built = await createArchiveCatalog(source, settings);
  files.set("catalog.json", built.bytes);
  opened.length = 0;
  const expectedRoot = await computeMerkleRoot(
    groups.flat().map((i) => records[i]!),
    tree,
  );
  const options: ReconstructionOptions = {
    schemaVersion: 1,
    policy: createVerificationPolicy(scope),
    expectedRoot,
    manifestDigest: built.catalog.manifestDigest,
    catalogDigest: built.catalogDigest,
  };
  return { files, source, options, opened, settings, built };
}
