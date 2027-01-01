import { createHash } from "node:crypto";
import type { CoverageManifest } from "../src/index.js";
import { openPagedManifest, writePagedManifest, type ManifestPageReadOptions, type ManifestPageWriteOptions } from "../src/reconstructionApi.js";

export const pin = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
export const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
export const parse = (data: Uint8Array) => JSON.parse(Buffer.from(data).toString());

export async function fixture(manifest: CoverageManifest, options: ManifestPageWriteOptions = { pageSize: 1 }) {
  const objects = new Map<string, Uint8Array>();
  const read = (digest: string) => objects.get(digest) ?? null;
  function put(value: unknown) {
    const bytes = encode(value);
    const digest = pin(bytes);
    objects.set(digest, bytes);
    return digest;
  }
  const packed = await writePagedManifest(
    manifest,
    (digest, bytes) => {
      objects.set(digest, bytes.slice());
    },
    options,
  );
  const index = parse(packed.index);
  const open = (opts?: ManifestPageReadOptions) => openPagedManifest(packed.index, packed.indexSha256, read, opts);
  function repin() {
    const bytes = encode(index);
    return openPagedManifest(bytes, pin(bytes), read);
  }
  return { objects, read, put, packed, index, open, repin };
}
