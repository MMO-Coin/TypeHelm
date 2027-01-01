import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createCoverage, getCoverageSummary } from "../src/coverage.js";
import { CoveragePersistence, createMemoryCoverageStore, type CoverageSlots } from "../src/recoveryApi.js";
import { cursorFixture, cursorOptions as options, signaturePolicy } from "./cursor-fixture.js";
import { error } from "./coverage-fixture.js";

async function fixture() {
  const { tracker, check, expected } = cursorFixture();
  const store = createMemoryCoverageStore();
  const db = new CoveragePersistence(tracker, options, store);
  await check(0);
  const first = await (await db.begin(null)).commit();
  await check(4);
  const second = await (await db.begin(first)).commit();
  const slots = await store.load(0, 1 << 20);
  const fresh = createCoverage(expected, { policy: signaturePolicy });
  const read = (values: CoverageSlots) => new CoveragePersistence(fresh, options, { load: () => values, commit: () => "conflict" });
  return { first, second, a: slots[0]!, b: slots[1]!, read, fresh };
}

it.each(["truncated", "cursor", "length", "checksum", "non-ascii", "empty"])("falls back after %s damage without combining generations", async (kind) => {
  const { first, a, b, read, fresh } = await fixture();
  let bad = Buffer.from(b);
  if (kind === "truncated") bad = bad.subarray(0, 200);
  else if (kind === "empty") bad = Buffer.alloc(0);
  else if (kind === "cursor") bad[bad.indexOf('"nextPosition":"') + 16] = 56;
  else if (kind === "length") bad[bad.indexOf('"length":') + 9] = 48;
  else if (kind === "checksum") bad[bad.indexOf('"digest":"') + 10] = 122;
  else bad[65] = 255;
  const db = read([a, bad]);
  expect(await db.recover(() => true)).toEqual(first);
  expect(getCoverageSummary(fresh).verifiedRecords).toBe(1n);
});

it("rejects two damaged slots, swapped slots and invalid store responses", async () => {
  const { a, b, read } = await fixture();
  for (const slots of [[a.slice(0, 5), b.slice(0, 5)], [b, a], [a], [null, null, b]]) {
    await expect(read(slots as unknown as CoverageSlots).load()).rejects.toThrow();
  }
});

it.each([
  "position",
  "unknown",
  "digest",
  "revision",
  "order",
  "duplicate",
  "execution",
  "state",
  "cursor",
  "extra",
  "generation",
  "lineage",
  "manifest",
  "batch",
])("rejects a checksummed invalid %s without touching live state", async (kind) => {
  const { a, b, read, fresh } = await fixture();
  const envelope = JSON.parse(Buffer.from(b).toString());
  const { payload } = envelope;
  const [entry] = payload.entries;
  switch (kind) {
    case "position":
      entry[0] = "100";
      break;
    case "unknown":
      entry[0] = "00";
      break;
    case "digest":
      entry[2] = "1".repeat(64);
      break;
    case "revision":
      entry[1] = "0";
      break;
    case "order":
      payload.entries.reverse();
      break;
    case "duplicate":
      payload.entries.push(entry);
      break;
    case "execution":
      entry[6] = "failed";
      break;
    case "state":
      entry[4] = true;
      break;
    case "cursor":
      payload.cursor.complete = true;
      break;
    case "extra":
      payload.unknown = true;
      break;
    case "generation":
      payload.generation = "4";
      break;
    case "lineage":
      payload.previousDigest = "0".repeat(64);
      break;
    case "manifest":
      payload.cursor.manifestRef = "other";
      break;
    case "batch":
      payload.cursor.batch.pendingPositions = [];
      break;
  }
  const text = JSON.stringify(payload);
  envelope.digest = createHash("sha256").update(text).digest("hex");
  envelope.length = text.length;
  await expect(read([a, Buffer.from(JSON.stringify(envelope))]).recover(() => true)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(getCoverageSummary(fresh).retrievedRecords).toBe(0n);
});

it("rejects a future checkpoint schema instead of silently resuming older work", async () => {
  const { a, b, read } = await fixture();
  const future = Buffer.from(Buffer.from(b).toString().replace('"schemaVersion":1', '"schemaVersion":2'));
  await expect(read([a, future]).load()).rejects.toThrowError(error("UNSUPPORTED_SCHEMA"));
});

it("rejects an oversized store response before decoding", async () => {
  const { read } = await fixture();
  await expect(read([new Uint8Array(1048577), null]).load()).rejects.toThrowError(error("LIMIT_EXCEEDED"));
});
