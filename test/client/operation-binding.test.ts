import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { bindBusinessOperation, deriveBusinessOperationId, type BusinessOperation, type BusinessOperationBinding } from "@typehelm/cli/execution";
import { refund, refundId } from "../fixtures/production/operations.js";
import { key } from "../proof-f2.js";

it("preserves the original op:v1 digest and every economic mapping vector", async () => {
  const bytes = readFileSync(new URL("../fixtures/adoption/economic-operations.json", import.meta.url));
  expect(createHash("sha256").update(bytes).digest("hex")).toBe("651e382679b63b3f92a5946e3c3a7f16d3a17e30a14b01266a1f27fa640327f5");
  const vectors = JSON.parse(bytes.toString()) as (Omit<BusinessOperationBinding, "nonce"> & { nonce: string })[];
  expect(vectors).toHaveLength(11);
  const ids = new Set<string>();
  for (const vector of vectors) {
    const expected = { ...vector, nonce: BigInt(vector.nonce) };
    const bound = await bindBusinessOperation(expected);
    expect(bound).toEqual(expected);
    expect(bound.operationId).toBe(await deriveBusinessOperationId(expected));
    ids.add(bound.operationId);
  }
  expect(ids.size).toBe(11);
  expect(ids.has(refundId)).toBe(true);
});

it("snapshots the operation and the prior record before hashing and excludes transport details", async () => {
  const prior = { ...(await bindBusinessOperation(refund)) };
  const request = { ...refund, feePayer: key(52), blockhash: key(44), version: 1, proof: "F2" };
  const pending = bindBusinessOperation(request, prior);
  request.beneficiary = key(77);
  prior.nonce = 0n;
  const result = await pending;
  expect(result).toEqual({ ...refund, operationId: refundId });
  expect(Object.isFrozen(result)).toBe(true);
});

it("distinguishes another obligation from a conflicting beneficiary", async () => {
  const original = await bindBusinessOperation(refund);
  for (const change of [
    { nonce: refund.nonce + 1n },
    { scope: key(71) },
    { subject: key(72) },
    { programAddress: key(73) },
    { genesisHash: key(74) },
    { action: "rebate" },
  ]) {
    const changed = { ...refund, ...change };
    expect((await bindBusinessOperation(changed)).operationId).not.toBe(original.operationId);
    await expect(bindBusinessOperation(changed, original)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    await expect(bindBusinessOperation(refund, { ...original, ...change })).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
  }
  const redirected = { ...refund, beneficiary: key(75) };
  expect(await deriveBusinessOperationId(redirected)).toBe(original.operationId);
  await expect(bindBusinessOperation(redirected, original)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
  await expect(bindBusinessOperation(refund, { ...original, operationId: await deriveBusinessOperationId({ ...refund, nonce: 5n }) })).rejects.toMatchObject({
    code: "OPERATION_MISMATCH",
  });
});

it("requires exact u64 economic nonces without inventing a fallback", async () => {
  for (const nonce of [-1n, 1n << 64n, 0, Number(refund.nonce), "2", undefined, null])
    await expect(bindBusinessOperation({ ...refund, nonce } as BusinessOperation)).rejects.toMatchObject({ code: "INVALID_OPERATION" });
  expect((await bindBusinessOperation({ ...refund, nonce: 0n })).nonce).toBe(0n);
});
