import { decode, encode, type Instruction } from "./isa.js";

// The loader maps read-only data at zero and code at 2^32. Match the stripped
// two-segment layout in sbpf-v3.ld without requiring an assembler or linker.
export function executable(code: Instruction[], constants: Buffer): Buffer | undefined {
  const text = encode(code);
  if (!text || !decode(text)) return;
  const align = (n: number) => Math.ceil(n / 8) * 8;
  const names = Buffer.from("\0.rodata\0.text\0.shstrtab\0");
  const data = 176,
    start = data + align(Math.max(8, constants.length));
  const table = start + text.length,
    sections = align(table + names.length);
  const elf = Buffer.alloc(sections + 4 * 64);
  const word = (at: number, n: number) => elf.writeBigUInt64LE(BigInt(n), at);
  const entry = 0x100000000;
  elf.set([0x7f, 69, 76, 70, 2, 1, 1]);
  elf.writeUInt16LE(2, 16);
  elf.writeUInt16LE(247, 18);
  elf.writeUInt32LE(1, 20);
  word(24, entry);
  word(32, 64);
  word(40, sections);
  elf.writeUInt32LE(3, 48);
  [64, 56, 2, 64, 4, 3].forEach((n, i) => elf.writeUInt16LE(n, 52 + 2 * i));
  function segment(at: number, flags: number, offset: number, address: number, size: number) {
    elf.writeUInt32LE(1, at);
    elf.writeUInt32LE(flags, at + 4);
    [offset, address, address, size, size, 8].forEach((n, i) => word(at + 8 + i * 8, n));
  }
  function section(n: number, name: string, flags: number, offset: number, address: number, size: number) {
    const at = sections + n * 64;
    elf.writeUInt32LE(names.indexOf(name), at);
    elf.writeUInt32LE(n === 3 ? 3 : 1, at + 4);
    [flags, address, offset, size].forEach((v, i) => word(at + 8 + i * 8, v));
    word(at + 48, n === 3 ? 1 : 8);
  }
  segment(64, 4, data, 0, start - data);
  segment(120, 1, start, entry, text.length);
  section(1, ".rodata", 2, data, 0, start - data);
  section(2, ".text", 6, start, entry, text.length);
  section(3, ".shstrtab", 0, table, 0, names.length);
  constants.copy(elf, data);
  text.copy(elf, start);
  names.copy(elf, table);
  return elf;
}
