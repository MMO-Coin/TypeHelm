const MAX = (1n << 64n) - 1n;

export interface TransferFee {
  basisPoints: number;
  maximumFee: bigint;
}

/** Fee withheld from a transfer, in base units. The ceiling applies before the cap. */
export function transferFee(amount: bigint, fee?: TransferFee) {
  if (typeof amount !== "bigint" || amount < 0n || amount > MAX) throw new RangeError("Invalid transfer amount");
  if (!fee) return 0n;
  if (
    !Number.isInteger(fee.basisPoints) ||
    fee.basisPoints < 0 ||
    fee.basisPoints > 10000 ||
    typeof fee.maximumFee !== "bigint" ||
    fee.maximumFee < 0n ||
    fee.maximumFee > MAX
  )
    throw new RangeError("Invalid transfer fee");
  const charge = (amount * BigInt(fee.basisPoints) + 9999n) / 10000n;
  return charge > fee.maximumFee ? fee.maximumFee : charge;
}

/** Apply only to adapters that quote pool-side amounts before both token transfers. */
export function withTransferFees(price: (input: bigint) => bigint | null, inputFee?: TransferFee, outputFee?: TransferFee) {
  const incoming = inputFee && { ...inputFee },
    outgoing = outputFee && { ...outputFee };
  return (amount: bigint) => {
    const received = amount - transferFee(amount, incoming);
    if (!received) return null;
    const output = price(received);
    if (output === null) return null;
    return output - transferFee(output, outgoing);
  };
}

// Token-2022 places the account type after the 165-byte base account, even for mints.
function extensions(data: DataView, mint: boolean) {
  const result = new Map<number, DataView>();
  if (data.byteLength === (mint ? 82 : 165)) return result;
  if (data.byteLength < 166 || data.byteLength === 355 || data.getUint8(165) !== (mint ? 1 : 2)) throw new Error("Invalid Token-2022 account type");
  if (mint && new Uint8Array(data.buffer, data.byteOffset + 82, 83).some(Boolean)) throw new Error("Invalid mint padding");
  let i = 166;
  while (i < data.byteLength) {
    if (data.byteLength - i < 2 || data.getUint16(i, true) === 0) {
      if (new Uint8Array(data.buffer, data.byteOffset + i, data.byteLength - i).some(Boolean)) throw new Error("Invalid extension padding");
      break;
    }
    if (i + 4 > data.byteLength) throw new Error("Truncated token extension");
    const kind = data.getUint16(i, true),
      size = data.getUint16(i + 2, true);
    i += 4;
    if (i + size > data.byteLength || result.has(kind)) throw new Error("Invalid or repeated token extension");
    // Support transfer fees and passive mint metadata. Reject transfer hooks,
    // confidential transfers, memo requirements and unknown execution rules.
    if (
      mint
        ? !((kind === 1 && size === 108) || (kind === 18 && size === 64) || (kind === 19 && size >= 80))
        : !((kind === 2 && size === 8) || (kind === 7 && size === 0))
    )
      throw new Error("Unsupported Token-2022 extension");
    result.set(kind, new DataView(data.buffer, data.byteOffset + i, size));
    i += size;
  }
  return result;
}

export function validateVaultExtensions(data: DataView, hasFee: boolean) {
  if (extensions(data, false).has(2) !== hasFee) throw new Error("Vault transfer fee extension mismatch");
}

/** Decode a validated Token-2022 mint at the clock epoch of the pool snapshot. */
export function mintTransferFee(data: Uint8Array, epoch: bigint): TransferFee | undefined {
  if (typeof epoch !== "bigint" || epoch < 0n || epoch > MAX || data.length < 82 || data[45] !== 1) throw new Error("Invalid mint or epoch");
  const fee = extensions(new DataView(data.buffer, data.byteOffset, data.byteLength), true).get(1);
  if (!fee) return;
  const newer = fee.getBigUint64(90, true);
  if (newer < fee.getBigUint64(72, true) || fee.getUint16(88, true) > 10000 || fee.getUint16(106, true) > 10000)
    throw new Error("Invalid transfer fee schedule");
  const offset = epoch >= newer ? 90 : 72;
  return { basisPoints: fee.getUint16(offset + 16, true), maximumFee: fee.getBigUint64(offset + 8, true) };
}
