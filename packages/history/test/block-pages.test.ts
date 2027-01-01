import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { openManifestDirectory, writeManifestDirectory, createSqliteDirectoryScratch } from "../src/reconstructionApi.js";
import { error, scope, range } from "./coverage-fixture.js";

const digits = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function hash(index: number) {
  let n = 58 ** 3 + index,
    suffix = "";
  for (let i = 0; i < 4; i++) {
    suffix = digits[n % 58]! + suffix;
    n = Math.floor(n / 58);
  }
  return "1".repeat(29) + suffix;
}
function fixture(count: number) {
  let generated = 0;
  function* blocks() {
    for (let i = 0; i < count; i++) {
      const slot = 10n + BigInt(i);
      generated++;
      yield { slot, parentSlot: slot - 1n, blockHash: hash(i + 1), previousBlockhash: hash(i), expectedRecords: 150n };
    }
  }
  const endSlotExclusive = 10n + BigInt(count);
  const input = {
    schemaVersion: 1 as const,
    manifestRef: "large",
    scope: { ...scope, endSlotExclusive },
    expectedRecords: 150n * BigInt(count),
    ranges: [{ status: "missing" as const, startSlot: 10n, endSlotExclusive, evidenceRef: "catalog", blocks: blocks() }],
  };
  return { input, generated: () => generated };
}
async function exercise(count: number) {
  const dir = mkdtempSync(join(tmpdir(), "directory-scale-"));
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA temp_store=FILE; PRAGMA temp.cache_size=-1024");
    const scratch = createSqliteDirectoryScratch(db);
    const { input, generated } = fixture(count);
    const config = { scratch, limits: { maxActiveManifestPages: 1 }, blockPageSize: Math.min(1024, count / 10), fanout: 3 };
    let peak = 0;
    const packed = await writeManifestDirectory(
      input,
      (pin, data) => {
        peak = Math.max(peak, data.length);
        writeFileSync(join(dir, pin), data);
      },
      config,
    );
    expect(generated()).toBe(count);
    expect(peak).toBeLessThan(1024 * 1024);
    expect(packed.index.length).toBeLessThan(1024);
    let reads = 0;
    const opened = await openManifestDirectory(
      packed.index,
      packed.indexSha256,
      (pin) => {
        reads++;
        return readFileSync(join(dir, pin));
      },
      config,
    );
    expect(opened.coverage).toMatchObject({ expectedRecords: 150n * BigInt(count), missingRecords: 150n * BigInt(count), positions: [] });
    expect(opened.stats()).toEqual({ activePages: 1, loadingPages: 0 });
    reads = 0;
    expect((await opened.blockAt(BigInt(count) + 8n)).start).toBe(BigInt(count - 2) * 150n);
    expect(reads).toBeLessThan(12);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
it("streams block descriptors with a one-page cache", () => exercise(100));
it("detects duplicate hashes with an isolated temporary index for each pass", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const scratch = createSqliteDirectoryScratch(db);
    const a = scratch("block"),
      b = scratch("block");
    expect([a(hash(1)), b(hash(1)), a(hash(1)), b(hash(1))]).toEqual([true, true, false, false]);
    expect(db.prepare("SELECT name FROM main.sqlite_schema").get()).toBeUndefined();
  } finally {
    db.close();
  }
});
if (process.env.TYPEHELM_DIRECTORY_SCALE === "1")
  it("streams two million block descriptors and reopens 300M logical positions", { timeout: 600000 }, () => exercise(2_000_000));

it("enforces scratch limits before reading an unbounded block list", async () => {
  const f = fixture(500);
  await expect(writeManifestDirectory(f.input, () => {}, { verificationLimits: { maxIntervals: 10 } })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  expect(f.generated()).toBeLessThanOrEqual(11);
});
it.each(["duplicate", "overlap", "parent", "short", "extra"])("rejects %s across block pages", async (mode) => {
  const blocks = [10, 11, 12].map((i) => range(i, "missing", 1n).blocks[0]!);
  if (mode === "overlap") blocks[1]!.slot = 10n;
  if (mode === "duplicate") blocks[2]!.blockHash = blocks[0]!.blockHash;
  if (mode === "parent") blocks[2]!.previousBlockhash = blocks[0]!.blockHash;
  if (mode === "short") blocks.pop();
  if (mode === "extra") blocks.push(blocks[0]!);
  const input = { ...fixture(3).input, expectedRecords: 3n, ranges: [{ ...fixture(3).input.ranges[0]!, blocks }] };
  await expect(writeManifestDirectory(input, () => {}, { blockPageSize: 1 })).rejects.toThrowError(error("INVALID_MANIFEST"));
});
