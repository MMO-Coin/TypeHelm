import { AccountRole, getAddressDecoder } from "@solana/kit";
import { it, expect } from "vitest";
import { mintTransferFee, transferFee, withTransferFees, type DexVenue, planMultiHopSwap } from "../../src/compute.js";
import { hopRoutes } from "../../src/multi-hop.js";

const key = (i: number) => getAddressDecoder().decode(new Uint8Array(32).fill(i));
const owner = key(90);
const intent = {
  owner,
  source: key(11),
  destination: key(14),
  inputMint: key(1),
  outputMint: key(4),
  amountIn: 1000n,
  minimumAmountOut: 900n,
  outputValue: { lamports: 1n, units: 1n },
};
const intermediates = [2, 3].map((i) => ({ mint: key(i), account: key(10 + i) }));
function edge(a: number, b: number, opts: Partial<DexVenue> = {}): DexVenue {
  const programAddress = key(a + 20);
  return {
    id: a + "-" + b,
    programAddress,
    inputMint: key(a),
    outputMint: key(b),
    validFromSlot: BigInt(a),
    expiresAtSlot: 100n - BigInt(b),
    additionalCostLamports: 2n,
    quote: (n) => n + 10n,
    build: (n, min) => ({
      programAddress,
      accounts: [a, b].map((i) => ({ address: key(i + 10), role: AccountRole.WRITABLE })),
      data: Buffer.from(n + "," + min),
    }),
    ...opts,
  };
}

it("matches fee rounding, caps, zero and full withholding at u64 limits", () => {
  const fee = { basisPoints: 37, maximumFee: 20n };
  expect(transferFee(0n, fee)).toBe(0n);
  expect(transferFee(1n, fee)).toBe(1n);
  expect(transferFee(1001n, fee)).toBe(4n);
  expect(transferFee((1n << 64n) - 1n, fee)).toBe(20n);
  expect(withTransferFees((x) => x, fee, fee)(1000n)).toBe(992n);
  expect(withTransferFees((x) => x, { basisPoints: 10000, maximumFee: 500n })(500n)).toBeNull();
  expect(() => transferFee(1n << 64n, fee)).toThrow();
  expect(() => transferFee(1n, { ...fee, basisPoints: 10001 })).toThrow();
});

it("selects the correct epoch schedule, rejects unknown extensions and handles sliced buffers", () => {
  const mint = Buffer.alloc(315).subarray(37);
  mint[45] = 1;
  mint[165] = 1;
  mint[166] = 1;
  mint[168] = 108;
  mint.writeBigUInt64LE(500n, 250);
  mint.writeUInt16LE(37, 258);
  mint.writeBigUInt64LE(15n, 260);
  mint.writeBigUInt64LE(42n, 268);
  mint.writeUInt16LE(400, 276);
  expect(mintTransferFee(mint, 14n)).toEqual({ basisPoints: 37, maximumFee: 500n });
  expect(mintTransferFee(mint, 15n)).toEqual({ basisPoints: 400, maximumFee: 42n });
  expect(mintTransferFee(mint.subarray(0, 82), 15n)).toBeUndefined();
  expect(() => mintTransferFee(mint.subarray(0, 277), 15n)).toThrow();
  expect(() => mintTransferFee(Buffer.concat([mint, mint.subarray(166)]), 15n)).toThrow();
  mint[166] = 14;
  expect(() => mintTransferFee(mint, 15n)).toThrow(/Unsupported/);
});

it("covers up to three directed swaps with protected downstream inputs and no mint loops", () => {
  const markets = [edge(1, 2), edge(2, 3), edge(3, 4), edge(2, 1), edge(2, 4), edge(1, 4)];
  const defaults = hopRoutes(owner, markets, intent, { intermediates });
  expect(defaults.routes.map((r) => r.instructions.length).sort()).toEqual([1, 2]);
  const plans = hopRoutes(owner, markets, intent, { intermediates, maxHops: 3, bridgeMarginBps: 100 });
  expect(plans.routes.map((r) => r.instructions.length).sort()).toEqual([1, 2, 3]);
  const path = plans.routes.find((r) => r.instructions.length === 3)!;
  expect(path).toMatchObject({ intermediateAccounts: intermediates, validFromSlot: 3n, expiresAtSlot: 96n, additionalCostLamports: 6n });
  const legs = plans.paths.get(path.id)!;
  expect(legs[0]!.minimumAmountOut).toBe(999n);
  expect(legs[1]!.amountIn).toBe(legs[0]!.minimumAmountOut);
  expect(legs[2]!.amountIn).toBe(legs[1]!.minimumAmountOut);
  expect(legs[2]!.minimumAmountOut).toBe(900n);
  expect(path.instructions.map((ix) => Buffer.from(ix.data!).toString())).toEqual(["1000,999", "999,998", "998,900"]);
});

it("keeps a direct fallback for incompatible lifetimes, malformed builders and shallow bridges", () => {
  const direct = edge(1, 4);
  const markets = [
    direct,
    edge(1, 2, { expiresAtSlot: 5n }),
    edge(2, 4, { validFromSlot: 6n }),
    edge(1, 3),
    edge(3, 4, { build: () => ({ programAddress: key(99) }) }),
  ];
  const result = hopRoutes(owner, markets, intent, { intermediates });
  expect(result.routes).toHaveLength(1);
  expect(result.skipped.map((s) => s.reason).sort()).toEqual(["Disjoint quote lifetimes", "Hop program mismatch"]);
  expect(() => hopRoutes(owner, [edge(1, 2), edge(2, 4, { maxInput: 1000n })], intent, { intermediates })).toThrow(/No viable/);
  expect(() => hopRoutes(owner, [edge(1, 2), edge(2, 4, { inputStep: 3n })], intent, { intermediates })).toThrow(/No viable/);
  expect(() => hopRoutes(owner, [direct], intent, { intermediates: [{ mint: key(3), account: intent.source }] })).toThrow(/Repeated/);
  expect(() => hopRoutes(owner, [direct, direct], intent, { intermediates })).toThrow(/Duplicate/);
});

it("bounds simulation fanout while keeping a direct alternative", async () => {
  const markets = Array.from({ length: 11 }, (_, i) => edge(1, 2, { id: "pool" + i }));
  const { routes } = hopRoutes(owner, [edge(1, 4), ...markets, edge(2, 4)], intent, { intermediates });
  expect(routes).toHaveLength(8);
  expect(routes.some((r) => r.instructions.length === 1)).toBe(true);
  const rpc = {} as Parameters<typeof planMultiHopSwap>[0];
  await expect(
    planMultiHopSwap(rpc, owner, markets, intent, { intermediates, maxPriorityFeeLamports: 100n, abortSignal: AbortSignal.abort() }),
  ).rejects.toThrow(/abort/i);
});
