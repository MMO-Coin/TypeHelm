import { decode, encode } from "./isa.js";
import { optimize, type Counts } from "./fuse.js";

export type NativeReport = { status: "fallback"; reason: string } | ({ status: "optimized" | "unchanged"; inputSlots: number; outputSlots: number } & Counts);

/** Only accept the stripped two-segment executable produced by sbpf-v3.ld.
 * The assembler has resolved all data references. Text addresses can change
 * because every transfer in the supported ISA is PC-relative or a syscall. */
function layout(elf: Buffer) {
  if (
    elf.length < 176 ||
    elf.readUInt32BE(0) !== 0x7f454c46 ||
    elf[4] !== 2 ||
    elf[5] !== 1 ||
    elf.readUInt16LE(16) !== 2 ||
    elf.readUInt16LE(18) !== 247 ||
    elf.readUInt32LE(48) !== 3 ||
    elf.readBigUInt64LE(24) !== 0x100000000n ||
    elf.readBigUInt64LE(32) !== 64n ||
    elf.readUInt16LE(54) !== 56 ||
    elf.readUInt16LE(56) !== 2 ||
    elf.readUInt16LE(58) !== 64 ||
    elf.readUInt16LE(60) !== 4 ||
    elf.readUInt16LE(62) !== 3
  )
    return;
  const word = (p: number) => Number(elf.readBigUInt64LE(p));
  const sh = word(40),
    ro = sh + 64,
    text = sh + 128,
    names = sh + 192,
    ph = 120;
  if (
    sh < 176 ||
    sh + 256 !== elf.length ||
    elf.readUInt32LE(ro + 4) !== 1 ||
    elf.readUInt32LE(text + 4) !== 1 ||
    elf.readUInt32LE(names + 4) !== 3 ||
    elf.readUInt32LE(64) !== 1 ||
    elf.readUInt32LE(68) !== 4 ||
    elf.readUInt32LE(ph) !== 1 ||
    elf.readUInt32LE(ph + 4) !== 1 ||
    word(ph + 16) !== 0x100000000 ||
    word(text + 16) !== 0x100000000 ||
    word(ro + 16) !== 0 ||
    word(80) !== 0
  )
    return;
  const start = word(text + 24),
    size = word(text + 32);
  if (
    word(72) !== 176 ||
    word(ro + 24) !== 176 ||
    word(96) !== word(ro + 32) ||
    word(104) !== word(ro + 32) ||
    start !== 176 + word(ro + 32) ||
    start !== word(ph + 8) ||
    size !== word(ph + 32) ||
    size !== word(ph + 40) ||
    start + size !== word(names + 24) ||
    start + size + word(names + 32) > sh ||
    start % 8 ||
    size % 8
  )
    return;
  return { start, size, sh, text, names, ph };
}

export function nativeV3(elf: Buffer, directEntry = false): { binary: Buffer; report: NativeReport } {
  const fallback = (reason: string) => ({ binary: elf, report: { status: "fallback" as const, reason } });
  const format = layout(elf);
  if (!format) return fallback("unsupported ELF layout");
  const { start, size, sh, text, names, ph } = format;
  const original = elf.subarray(start, start + size);
  const code = decode(original);
  if (!code) return fallback("unsupported instruction or control flow");
  const counts: Counts = { coalesced: 0, fused: 0, narrowed: 0, forwarded: 0, thunks: 0 };
  const result = encode(optimize(code, counts, directEntry));
  if (!result || result.length > size || !decode(result)) return fallback("unsupported branch layout");
  const saved = size - result.length;
  const report = { ...counts, inputSlots: size / 8, outputSlots: result.length / 8 };
  if (!saved) return { binary: elf, report: { ...report, status: "unchanged" } };
  const binary = Buffer.concat([elf.subarray(0, start), result, elf.subarray(start + size)]);
  const put = (p: number, x: number) => binary.writeBigUInt64LE(BigInt(x), p);
  put(40, sh - saved);
  put(ph + 32, result.length);
  put(ph + 40, result.length);
  put(text - saved + 32, result.length);
  put(names - saved + 24, start + result.length);
  if (!layout(binary)) return fallback("unrecognized output layout");
  return { binary, report: { ...report, status: "optimized" } };
}

// Run last, after nativeV3 has rewritten the section offsets. The loader
// uses PT_LOAD. Keep both segments and all virtual addresses unchanged.
export function compactV3(elf: Buffer, textOnly = false) {
  const format = layout(elf);
  if (!format || !decode(elf.subarray(format.start, format.start + format.size))) return;
  const result = Buffer.from(elf.subarray(0, format.start + format.size));
  result.writeBigUInt64LE(0n, 40);
  result.fill(0, 58, 64);
  // Only the direct emitter can certify that no constant addresses exist.
  // Drop its empty data segment and move the code header alongside the ELF header.
  if (textOnly && format.start === 184 && result.subarray(176, 184).every((b) => b === 0)) {
    const packed = Buffer.concat([result.subarray(0, 64), result.subarray(120, 176), result.subarray(184)]);
    packed.writeUInt16LE(1, 56);
    packed.writeBigUInt64LE(120n, 72);
    return packed;
  }
  return result;
}
