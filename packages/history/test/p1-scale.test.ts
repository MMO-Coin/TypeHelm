import { expect, it } from "vitest";
import type { HistoricalStreamInput } from "../src/index.js";
import { createRecoverySession, resumeRecovery, type RecoverySession } from "../src/recoveryApi.js";
import { absent, batchSize, signedWindow, verified, width } from "./signed-window-fixture.js";

it("A • verifies 10,000 signed records under the default policy and restores identical complete coverage", { timeout: 120000 }, async () => {
  const window = signedWindow(1);
  const options = window.options(0);
  const session = await createRecoverySession(window.expected, options);
  const input = await window.inputs(0);
  let count = 0;
  for (let i = 0; i < width / batchSize; i++) count += verified(await session.processBatch(({ position }) => input(Number(position))));
  expect(count).toBe(width);
  const head = await session.commitProgress();
  const summary = session.getRecoverySummary();
  expect(summary).toMatchObject({ expectedRecords: 10000n, readyRecords: 10000n, complete: true, remainingRecords: 0n });
  session.close();
  const restored = await resumeRecovery(window.expected, options, (h) => h.digest === head.digest);
  expect(restored.getRecoverySummary()).toEqual(summary);
  expect([...restored.listMissingRanges()]).toEqual([]);
  expect(await restored.commitProgress()).toEqual(head);
  restored.close();
});

function missing(session: RecoverySession) {
  const positions: number[] = [];
  for (const range of session.listMissingRanges()) {
    for (let p = range.start; p < range.endExclusive; p++) positions.push(Number(p));
  }
  return positions;
}

it("B • persists 90,000 ready records, restores the exact 10,000 gaps and verifies only the missing records", { timeout: 300000 }, async () => {
  const window = signedWindow(10);
  const pins: string[] = [];
  let ready = 0,
    remaining = 0n;
  for (let id = 0; id < 10; id++) {
    const session = await createRecoverySession(window.expected, window.options(id));
    const input = await window.inputs(id);
    const gaps: number[] = [];
    let items: HistoricalStreamInput[] = [];
    for (let i = 0; i < width; i++) {
      const p = id * width + i;
      if (absent(p)) gaps.push(p);
      else items.push(input(i));
      if (items.length === batchSize) {
        ready += verified(await session.processBatch(items));
        items = [];
      }
    }
    if (items.length) ready += verified(await session.processBatch(items));
    expect(missing(session)).toEqual(gaps);
    expect(session.getRecoverySummary()).toMatchObject({ readyRecords: 9000n, missingRecords: 1000n, complete: false });
    remaining += session.getRecoverySummary().remainingRecords;
    pins.push((await session.commitProgress()).digest);
    session.close();
  }
  expect([ready, remaining]).toEqual([90000, 10000n]);
  let recovered = 0,
    finalReady = 0n;
  for (let id = 0; id < 10; id++) {
    const options = window.options(id);
    const session = await resumeRecovery(window.expected, options, (h) => h.digest === pins[id]);
    const input = await window.inputs(id);
    const positions = missing(session);
    expect(positions.length).toBe(1000);
    expect(positions.every(absent)).toBe(true);
    for (let start = 0; start < positions.length; start += batchSize) {
      const items = positions.slice(start, start + batchSize).map((p) => input(p - id * width));
      recovered += verified(await session.processBatch(items));
    }
    const head = await session.commitProgress();
    expect(head.previousDigest).toBe(pins[id]);
    session.close();
    const restored = await resumeRecovery(window.expected, options, (h) => h.digest === head.digest);
    expect(restored.getRecoverySummary()).toMatchObject({ complete: true, remainingRecords: 0n, disputedRecords: 0n });
    finalReady += restored.getRecoverySummary().readyRecords;
    restored.close();
  }
  expect([recovered, finalReady]).toEqual([10000, 100000n]);
});
