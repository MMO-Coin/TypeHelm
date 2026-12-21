import { CALL, EXIT, IMM, MOV, WIDE, type Instruction } from "./isa.js";
import { executable } from "./executable.js";

// A refused lowering discards the entire in-memory program. Compiler bugs
// still propagate, even when the host has a working LLVM installation.
export class Unsupported extends Error {}
export function check(ok: unknown): asserts ok {
  if (!ok) throw new Unsupported();
}

export function assembler(compact: boolean) {
  const code: Instruction[] = [];
  const errors = new Map<string, { status: number; message: string; branches: Instruction[] }>();
  let data = Buffer.alloc(8);
  let frame = 0;

  function ins(op: number, dst = 0, src = 0, imm = 0, off = 0) {
    const i: Instruction = { op, dst, src, imm, off };
    code.push(i);
    return i;
  }
  function literal(reg: number, n: bigint) {
    const low = Number(BigInt.asIntN(32, n));
    if (n <= 0x7fffffffn) ins(IMM, reg, 0, low);
    else ins(WIDE, reg, 0, low).high = Number(BigInt.asIntN(32, n >> 32n));
  }
  function fraction(dst: number, scratch: number, rate: number, scale: number, ceil: boolean) {
    // floor(a/c)*b + floor(((a%c)*b + bias)/c). b <= c bounds both products.
    ins(MOV, scratch, dst);
    ins(0x97, scratch, 0, scale);
    ins(0x27, scratch, 0, rate);
    if (ceil) ins(0x07, scratch, 0, scale - 1);
    ins(0x37, scratch, 0, scale);
    ins(0x37, dst, 0, scale);
    ins(0x27, dst, 0, rate);
    ins(0x0f, dst, scratch);
  }
  function bind(...branches: Instruction[]) {
    for (const branch of branches) branch.target = code.length;
  }
  function reserve(size = 8) {
    frame += Math.ceil(size / 8) * 8;
    check(frame <= 4096);
    return -frame;
  }
  function ptr(dst: number, base: number, off: number) {
    if (dst !== base) ins(MOV, dst, base);
    if (off) ins(0x07, dst, 0, off);
  }
  function constant(bytes: Buffer) {
    const offset = data.length;
    data = Buffer.concat([data, bytes]);
    return offset;
  }
  function fail(branch: Instruction, status: number, text: string, custom = false) {
    const message = compact ? "" : custom ? text : "TypeSOL: " + text;
    const key = status + " " + message;
    let block = errors.get(key);
    if (!block) errors.set(key, (block = { status, message, branches: [] }));
    block.branches.push(branch);
  }
  function finish() {
    for (const { status, message, branches } of errors.values()) {
      bind(...branches);
      if (!compact) {
        const text = Buffer.from(message);
        ins(IMM, 1, 0, constant(text));
        ins(IMM, 2, 0, text.length);
        ins(CALL, 0, 0, 0x207559bd); // sol_log_
      }
      ins(IMM, 0, 0, status);
      ins(EXIT);
    }
    return executable(code, data);
  }
  return { code, ins, literal, fraction, bind, reserve, ptr, constant, fail, finish };
}
export type Assembler = ReturnType<typeof assembler>;
