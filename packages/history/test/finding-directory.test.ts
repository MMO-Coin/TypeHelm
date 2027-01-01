import { expect, it } from "vitest";
import { FindingDirectory, nodeBytes } from "../src/findingDirectory.js";
import { error } from "./coverage-fixture.js";
import { pin } from "./page-fixture.js";

function memory() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    read: (digest: string) => objects.get(digest) ?? null,
    write(digest: string, bytes: Uint8Array) {
      expect(pin(bytes)).toBe(digest);
      objects.set(digest, bytes);
    },
  };
}
const data = Uint8Array.of(1, 2, 3);

it("updates only a bounded immutable path across u64 page indices", async () => {
  const store = memory();
  const count = (1n << 64n) - 1n;
  const dir = new FindingDirectory(store, count);
  expect(await dir.read(count - 1n, 3)).toBeNull();
  const first = await dir.replace(0n, null, data);
  const oldRoot = dir.root!;
  expect(store.objects.size).toBe(17);
  for (const index of [15n, 16n, 255n, 256n, (1n << 53n) + 1n, count - 1n]) {
    const bytes = Uint8Array.of(Number(index & 255n));
    await dir.replace(index, null, bytes);
    expect((await dir.read(index, 1))?.bytes).toEqual(bytes);
  }
  expect(await dir.read(0n, 3)).toEqual({ digest: first, bytes: data });
  expect(pin(store.objects.get(oldRoot)!)).toBe(oldRoot);
  expect(dir.root).not.toBe(oldRoot);
  await expect(dir.read(count, 3)).rejects.toThrow();
  await expect(dir.read(-1n, 3)).rejects.toThrow();
});

it("rejects duplicate publication, stale overwrites and simultaneous conflicting writers", async () => {
  const store = memory();
  const dir = new FindingDirectory(store, 2n);
  const first = await dir.replace(0n, null, data);
  await expect(dir.replace(0n, null, data)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  const both = await Promise.allSettled([dir.replace(0n, first, Uint8Array.of(4)), dir.replace(0n, first, Uint8Array.of(5))]);
  expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  await expect(dir.replace(0n, first, data)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it.each(["missing", "corrupt", "truncated", "oversized", "stale", "directory"])("fails closed on %s data", async (mode) => {
  const store = memory();
  const dir = new FindingDirectory(store, 18n);
  const first = await dir.replace(17n, null, data);
  const digest = await dir.replace(17n, first, Uint8Array.of(7, 8, 9));
  if (mode === "missing") store.objects.delete(digest);
  if (mode === "corrupt") store.objects.get(digest)!.fill(0);
  if (mode === "truncated") store.objects.set(digest, new Uint8Array(2));
  if (mode === "oversized") store.objects.set(digest, new Uint8Array(4));
  if (mode === "stale") store.objects.set(digest, store.objects.get(first)!);
  if (mode === "directory") store.objects.get(dir.root!)!.fill(0);
  await expect(dir.read(17n, 3)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it("keeps the previous path on interrupted publication and detaches all I/O", async () => {
  const store = memory();
  const dir = new FindingDirectory(store, 17n);
  const digest = await dir.replace(0n, null, data);
  const root = dir.root;
  (await dir.read(0n, 3))!.bytes.fill(0);
  const write = store.write.bind(store);
  store.write = (key, bytes) => {
    if (bytes.length === nodeBytes) throw Error("interrupted");
    write(key, bytes);
  };
  await expect(dir.replace(0n, digest, Uint8Array.of(7, 8, 9))).rejects.toThrow("interrupted");
  expect(dir.root).toBe(root);
  expect((await dir.read(0n, 3))?.bytes).toEqual(data);
});
