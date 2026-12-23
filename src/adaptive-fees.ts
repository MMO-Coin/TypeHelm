// The caller supplies swapQuoteByInputToken from @orca-so/whirlpools-core.
// Keep the WASM dependency optional for clients that only use fixed fees.
function decodeOracle(v: DataView) {
  const u16 = (i: number) => v.getUint16(i, true),
    u32 = (i: number) => v.getUint32(i, true),
    u64 = (i: number) => v.getBigUint64(i, true);
  const adaptiveFeeConstants = {
    filterPeriod: u16(48),
    decayPeriod: u16(50),
    reductionFactor: u16(52),
    adaptiveFeeControlFactor: u32(54),
    maxVolatilityAccumulator: u32(58),
    tickGroupSize: u16(62),
    majorSwapThresholdTicks: u16(64),
  };
  const adaptiveFeeVariables = {
    lastReferenceUpdateTimestamp: u64(82),
    lastMajorSwapTimestamp: u64(90),
    volatilityReference: u32(98),
    tickGroupIndexReference: v.getInt32(102, true),
    volatilityAccumulator: u32(106),
  };
  return { tradeEnableTimestamp: u64(40), adaptiveFeeConstants, adaptiveFeeVariables };
}

function decodePool(v: DataView) {
  const u128 = (i: number) => v.getBigUint64(i, true) + (v.getBigUint64(i + 8, true) << 64n);
  return {
    feeTierIndexSeed: Uint8Array.of(v.getUint8(43), v.getUint8(44)),
    tickSpacing: v.getUint16(41, true),
    feeRate: v.getUint16(45, true),
    protocolFeeRate: v.getUint16(47, true),
    liquidity: u128(49),
    sqrtPrice: u128(65),
    tickCurrentIndex: v.getInt32(81, true),
    feeGrowthGlobalA: u128(165),
    feeGrowthGlobalB: u128(245),
    rewardLastUpdatedTimestamp: v.getBigUint64(261, true),
    rewardInfos: Array.from({ length: 3 }, (_, i) => ({ emissionsPerSecondX64: u128(365 + i * 128), growthGlobalX64: u128(381 + i * 128) })),
  };
}

export function tickData(v: DataView, i: number, initialized: boolean) {
  const read = (n: number) => (initialized ? v.getBigUint64(i + n, true) + (v.getBigUint64(i + n + 8, true) << 64n) : 0n);
  return {
    initialized,
    liquidityNet: BigInt.asIntN(128, read(0)),
    liquidityGross: read(16),
    feeGrowthOutsideA: read(32),
    feeGrowthOutsideB: read(48),
    rewardGrowthsOutside: [read(64), read(80), read(96)],
  };
}
export type QuoteArray = { startTickIndex: number; ticks: ReturnType<typeof tickData>[] };
export type AdaptiveQuote = (
  amount: bigint,
  aToB: boolean,
  slippageBps: number,
  pool: ReturnType<typeof decodePool>,
  oracle: ReturnType<typeof decodeOracle>,
  arrays: QuoteArray[],
  timestamp: bigint,
) => { tokenIn: bigint; tokenEstOut: bigint };

export function adaptiveQuote(engine: AdaptiveQuote, data: DataView, state: DataView, arrays: QuoteArray[], aToB: boolean, timestamp: bigint) {
  const pool = decodePool(data),
    oracle = decodeOracle(state);
  const { tickGroupSize, filterPeriod, decayPeriod } = oracle.adaptiveFeeConstants;
  if (
    !tickGroupSize ||
    pool.tickSpacing % tickGroupSize !== 0 ||
    filterPeriod >= decayPeriod ||
    oracle.tradeEnableTimestamp > timestamp ||
    oracle.adaptiveFeeVariables.lastReferenceUpdateTimestamp > timestamp ||
    oracle.adaptiveFeeVariables.lastMajorSwapTimestamp > timestamp
  )
    throw new Error("Invalid or inactive adaptive oracle");
  return (amount: bigint) => {
    if (amount < 1n || amount >= 1n << 64n) throw new RangeError("Invalid swap amount");
    // The SDK may reject an amount outside the available arrays. Never substitute the base fee.
    try {
      const result = engine(amount, aToB, 0, pool, oracle, arrays, timestamp);
      return result.tokenIn === amount && typeof result.tokenEstOut === "bigint" && result.tokenEstOut >= 0n && result.tokenEstOut < 1n << 64n
        ? result.tokenEstOut
        : null;
    } catch {
      return null;
    }
  };
}
