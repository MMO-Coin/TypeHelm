import { getAddressDecoder, getBase58Decoder, signature } from "@solana/kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JitoLandingTracker, type JitoReceipt } from "../../src/compute.js";

const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const market = { inputMint: key(1), outputMint: key(2) };
const receipt = (n: number): JitoReceipt => ({
  bundleId: n.toString(16).padStart(64, "0"),
  signature: signature(getBase58Decoder().decode(new Uint8Array(64).fill(n))),
});
const tip = { percentile: 25 as const, lamports: 1200n, capped: false };
const policy = { targetLandingBps: 8000, minResolved: 3 };
const landed = (n: number) => ({ bundle_id: receipt(n).bundleId, status: "Landed", landed_slot: 100 + n });
const status = (n: number, state = "confirmed", ok = true) => ({
  bundle_id: receipt(n).bundleId,
  transactions: [receipt(n).signature],
  slot: 100 + n,
  confirmation_status: state,
  err: ok ? { Ok: null } : { Err: "InstructionError" },
});
const response = (...value: unknown[]) => Response.json({ id: 1, jsonrpc: "2.0", result: { value } });
const failure = (n: number) => ({ bundle_id: receipt(n).bundleId, status: "Failed", landed_slot: null });
const pending = (n: number) => ({ bundle_id: receipt(n).bundleId, status: "Pending", landed_slot: null });
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", fetchMock.mockReset());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const request = (index: number) => JSON.parse(String(fetchMock.mock.calls[index]![1]?.body));

it("tracks accepted IDs once, separates delivery from execution, and restores private state", async () => {
  const tracker = new JitoLandingTracker(market);
  expect(tracker.report().landingBps).toBeNull();
  for (const i of [1, 2, 3, 4]) tracker.record(receipt(i), tip);
  expect(tracker.record(receipt(1), tip)).toBe(false);
  expect(() => tracker.record({ ...receipt(3), signature: receipt(1).signature }, tip)).toThrow(/Conflicting/);
  expect(() => tracker.record({ ...receipt(5), signature: receipt(1).signature }, tip)).toThrow(/Duplicate/);
  expect(await tracker.refresh()).toBe(0);
  vi.advanceTimersByTime(1000);
  fetchMock.mockResolvedValueOnce(response(landed(4), failure(2), pending(3), landed(1)));
  expect(await Promise.all([tracker.refresh(), tracker.refresh()])).toEqual([4, 0]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(request(0).method).toBe("getInflightBundleStatuses");
  expect(tracker.report()).toMatchObject({ accepted: 4, landed: 2, failed: 1, unknown: 1, landingBps: 6666, lowerBoundBps: 5000, confirmed: 0 });
  vi.advanceTimersByTime(1000);
  fetchMock.mockResolvedValueOnce(response(status(4, "finalized", false), status(1)));
  expect(await tracker.refresh()).toBe(2);
  expect(request(1)).toMatchObject({ method: "getBundleStatuses", params: [[receipt(1).bundleId, receipt(4).bundleId]] });
  expect(tracker.report()).toMatchObject({ confirmed: 1, executionFailed: 1, confirmedTipsLamports: 1200n });
  const resumed = JitoLandingTracker.restore(tracker.snapshot());
  expect(resumed.report()).toEqual(tracker.report());
  expect(resumed.matches(market)).toBe(true);
  vi.advanceTimersByTime(1000);
  fetchMock.mockResolvedValueOnce(response(landed(3)));
  expect(await resumed.refresh()).toBe(1);
  expect(resumed.report().landingBps).toBe(7500);
  vi.advanceTimersByTime(1000);
  fetchMock.mockResolvedValueOnce(response(status(3, "processed")));
  await resumed.refresh();
  expect(resumed.report().confirmed).toBe(1);
  vi.advanceTimersByTime(1000);
  fetchMock.mockResolvedValueOnce(response(status(3, "confirmed")));
  await resumed.refresh();
  expect(resumed.report()).toMatchObject({ confirmed: 2, confirmedTipsLamports: 2400n });
});
it("rotates five IDs at a time, respects request spacing and keeps missing replies unresolved", async () => {
  const tracker = new JitoLandingTracker(market);
  for (let i = 1; i <= 7; i++) tracker.record(receipt(i), tip, Date.now() - 10000);
  fetchMock.mockResolvedValueOnce(response(null)).mockResolvedValueOnce(response(landed(6)));
  expect(await tracker.refresh()).toBe(5);
  vi.advanceTimersByTime(999);
  expect(await tracker.refresh()).toBe(0);
  vi.advanceTimersByTime(1);
  expect(await tracker.refresh()).toBe(5);
  expect(request(1).params[0].slice(0, 2)).toEqual([receipt(6).bundleId, receipt(7).bundleId]);
  expect(tracker.report()).toMatchObject({ unknown: 6, landed: 1, lowerBoundBps: 1428 });
});
it("recovers delayed confirmations by exact ID and signature without accepting partial malformed batches", async () => {
  const tracker = new JitoLandingTracker(market);
  for (let i = 1; i <= 2; i++) tracker.record(receipt(i), tip, Date.now() - 310000);
  fetchMock.mockResolvedValueOnce(response(status(1), { ...status(2), transactions: [receipt(3).signature] }));
  await expect(tracker.refresh()).rejects.toThrow(/match/);
  expect(tracker.report().unknown).toBe(2);
  vi.advanceTimersByTime(1000);
  fetchMock.mockResolvedValueOnce(response(status(2), status(1)));
  expect(await tracker.refresh()).toBe(2);
  expect(tracker.report().confirmed).toBe(2);
  expect(await tracker.refresh()).toBe(0);
  vi.advanceTimersByTime(900000);
  expect(tracker.report().accepted).toBe(0);
  expect(tracker.report(3600000).accepted).toBe(2);
  vi.advanceTimersByTime(86400000);
  expect(JSON.parse(tracker.snapshot()).entries).toHaveLength(0);
});
it("never converts transport errors, unknown attempts or capped bids into pressure to pay more", async () => {
  const tracker = new JitoLandingTracker(market);
  for (let i = 1; i <= 5; i++) tracker.record(receipt(i), { ...tip, capped: i === 5 }, Date.now() - 5000);
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }));
  await expect(tracker.refresh()).rejects.toThrow(/429/);
  expect(tracker.report().unknown).toBe(5);
  expect(tracker.recommend(policy).reason).toBe("baseline");
  vi.advanceTimersByTime(1000);
  fetchMock.mockResolvedValueOnce(response(landed(1), landed(2), landed(3), pending(4), failure(5)));
  await tracker.refresh();
  expect(tracker.recommend(policy)).toMatchObject({ percentile: 25, reason: "hold" });
  expect(tracker.recommend(policy).tiers[0]).toMatchObject({ landed: 3, unknown: 1, failed: 0, lowerBoundBps: 7500 });
  for (let i = 6; i <= 8; i++) tracker.record(receipt(i), { ...tip, percentile: 50, lamports: 1900n });
  vi.advanceTimersByTime(1000);
  fetchMock.mockResolvedValueOnce(response(landed(6), landed(7), landed(8), pending(4)));
  await tracker.refresh();
  expect(tracker.recommend(policy).tiers[1]?.eligible).toBe(true);
  expect(tracker.recommend(policy)).toMatchObject({ percentile: 25, reason: "hold" });
  expect(() => tracker.recommend({ ...policy, minResolved: 0 })).toThrow();
});
it("steps up after resolved misses, returns to a cheaper tier after cooldown and refuses to chase the ceiling", async () => {
  const tracker = new JitoLandingTracker(market);
  for (let i = 1; i <= 3; i++) tracker.record(receipt(i), tip, Date.now() - 5000);
  fetchMock.mockResolvedValueOnce(response(failure(1), failure(2), failure(3)));
  await tracker.refresh();
  expect(tracker.recommend(policy)).toMatchObject({ percentile: 50, reason: "step-up" });
  expect(tracker.recommend({ ...policy, maxPercentile: 25 }).percentile).toBeNull();
  for (let i = 4; i <= 6; i++) tracker.record(receipt(i), { ...tip, percentile: 50, lamports: 1900n });
  vi.advanceTimersByTime(1000);
  fetchMock.mockResolvedValueOnce(response(landed(4), landed(5), landed(6)));
  await tracker.refresh();
  expect(tracker.recommend(policy)).toMatchObject({ percentile: 50, reason: "target-met" });
  vi.advanceTimersByTime(300000);
  expect(tracker.recommend(policy)).toMatchObject({ percentile: 25, reason: "retry-lower" });
  tracker.record(receipt(7), tip);
  expect(tracker.recommend(policy).percentile).toBe(50);
});
it("validates snapshots and serializes only tracking metadata", () => {
  const tracker = new JitoLandingTracker(market);
  const input = { ...receipt(1), transaction: "untrusted" };
  tracker.record(input, { ...tip });
  const json = tracker.snapshot();
  expect(json).not.toContain("untrusted");
  const data = JSON.parse(json);
  for (const bad of [
    { execution: "confirmed" },
    { submittedAtMs: Date.now() + 1000 },
    { signature: "xyz" },
    { tip: { ...tip, lamports: "-2" } },
    { outcome: "other" },
  ]) {
    expect(() => JitoLandingTracker.restore(JSON.stringify({ ...data, entries: [{ ...data.entries[0], ...bad }] }))).toThrow();
  }
  expect(() => JitoLandingTracker.restore(JSON.stringify({ ...data, entries: [data.entries[0], data.entries[0]] }))).toThrow(/Duplicate/);
});
it("stops monitoring on cancellation and makes no background requests afterward", async () => {
  const tracker = new JitoLandingTracker(market);
  tracker.record(receipt(1), tip, Date.now() - 5000);
  const controller = new AbortController();
  fetchMock.mockResolvedValueOnce(response(pending(1)));
  const task = tracker.monitor(controller.signal);
  await vi.advanceTimersByTimeAsync(10);
  controller.abort();
  await expect(task).rejects.toThrow(/abort/i);
  await vi.advanceTimersByTimeAsync(10000);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
