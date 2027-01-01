import { expect, it } from "vitest";
import { createCoverage } from "../src/coverage.js";
import { retrievedEntry, type Entry } from "../src/coverageState.js";
import { FindingPage, pageCapacity, pageShape } from "../src/findingPage.js";
import { accepted, countedWindow, error, hash, row } from "./coverage-fixture.js";
import { pin } from "./page-fixture.js";

const context = "a".repeat(64);
const shape = pageShape(0n, 4n, pageCapacity(520), 0n);
const tracker = createCoverage(accepted([row(0), row(1), row(2), row(3)]));
const entry: Entry = {
  ...retrievedEntry("b".repeat(64)),
  revision: 3n,
  verified: true,
  execution: "successful",
  parentSlot: 0n,
  previousBlockhash: hash(0),
  transactionsHash: "0".repeat(64),
};

async function seal(page: FindingPage) {
  const writes: Uint8Array[] = [];
  await page.flush(async (_, __, bytes) => {
    writes.push(bytes);
    return pin(bytes);
  });
  return { bytes: writes[0]!, digest: pin(writes[0]!) };
}

it("round trips every evidence field, including present zeroes, and preserves old generations", async () => {
  const page = new FindingPage(shape, context, null);
  page.write(0n, entry);
  page.write(2n, { ...entry, verified: false, execution: "failed", blocked: true, disputed: true, revision: (1n << 64n) - 1n });
  const first = await seal(page);
  const restored = new FindingPage(shape, context, { ...first, bytes: first.bytes.slice() });
  expect(restored.read(tracker, 0n)).toEqual(entry);
  expect(restored.read(tracker, 1n)).toBeUndefined();
  expect(restored.read(tracker, 2n)).toMatchObject({ execution: "failed", blocked: true, disputed: true, revision: (1n << 64n) - 1n });
  restored.write(1n, retrievedEntry("c".repeat(64)));
  const second = await seal(restored);
  expect(new DataView(first.bytes.buffer).getBigUint64(45)).toBe(1n);
  expect(new DataView(second.bytes.buffer).getBigUint64(45)).toBe(2n);
  expect(first.digest).toBe(pin(first.bytes));
  expect(second.digest).not.toBe(first.digest);
});

it("bounds the partial tail and rejects mismatched context, index and generation", async () => {
  const tail = pageShape(0n, 4n, 3n, 1n);
  const page = new FindingPage(tail, context, null);
  expect(page.byteLength).toBeLessThan(shape.size);
  for (const position of [2n, 4n]) expect(() => page.write(position, entry)).toThrowError(error("STALE_CHECKPOINT"));
  page.write(3n, entry);
  const saved = await seal(page);
  expect(() => new FindingPage(tail, "f".repeat(64), saved)).toThrow();
  expect(() => new FindingPage({ ...tail, index: 2n }, context, saved)).toThrow();
  expect(() => new FindingPage(shape, context, saved)).toThrow();
  expect(() => pageShape(0n, 4n, 3n, 2n)).toThrow();
  new DataView(saved.bytes.buffer).setBigUint64(45, 0n);
  expect(() => new FindingPage(tail, context, saved)).toThrow();
});

it("rejects unsupported status flags, noncanonical empty slots and unindexed positions", async () => {
  const page = new FindingPage(shape, context, null);
  page.write(0n, entry);
  const saved = await seal(page);
  const copy = () => new FindingPage(shape, context, saved);
  expect(() => copy().read(createCoverage(countedWindow(4n)), 0n)).toThrow();
  saved.bytes[53 + 40] = 255;
  expect(() => copy().read(tracker, 0n)).toThrow();
  saved.bytes[53 + 125 + 40] = 1;
  expect(() => copy().read(tracker, 1n)).toThrow();
  expect(() => page.write(0n, { ...entry, revision: 1n << 64n })).toThrow();
});
