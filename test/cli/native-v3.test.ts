import { describe, expect, it } from "vitest";
import { decode, encode, type Instruction, MOV, IMM, JA, CALL, EXIT, WIDE } from "../../src/compiler/sbpf/isa.js";
import { optimize } from "../../src/compiler/sbpf/fuse.js";
import { nativeV3 } from "../../src/compiler/sbpf/backend.js";

function ins(op: number, dst = 0, src = 0, imm = 0, off = 0): Instruction {
  return { op, dst, src, imm, off };
}
const branch = (target: number, op = JA, dst = 0, src = 0, imm = 0) => ({ ...ins(op, dst, src, imm), target });
function rewrite(program: Instruction[]) {
  const raw = encode(program)!;
  const counts = { coalesced: 0, fused: 0, narrowed: 0, forwarded: 0, thunks: 0 };
  const packed = encode(optimize(decode(raw)!, counts))!;
  expect(packed.length).toBeLessThanOrEqual(raw.length);
  return { code: decode(packed)!, counts };
}

// Independent execution model for the straight-line and branching subset used
// by the randomized test. Observe all return registers and every stack byte.
function execute(code: Instruction[], seed: number) {
  const r = Array.from({ length: 11 }, (_, i) => BigInt(i * 17 + seed));
  r[10] = 64n;
  const stack = Buffer.alloc(64, seed & 255);
  const word = (x: bigint) => BigInt.asUintN(64, x);
  let pc = 0;
  for (let step = 0; step <= 32 * code.length; step++) {
    const { op, dst, src, imm, off, target } = code[pc++];
    const x = r[dst],
      y = op & 8 ? r[src] : word(BigInt(imm));
    switch (op) {
      case MOV:
      case IMM:
        r[dst] = y;
        break;
      case WIDE:
        r[dst] = word((BigInt(code[pc - 1].high!) << 32n) | BigInt(imm >>> 0));
        break;
      case 0x07:
      case 0x0f:
        r[dst] = word(x + y);
        break;
      case 0x1f:
        r[dst] = word(x - y);
        break;
      case 0x2f:
        r[dst] = word(x * y);
        break;
      case 0xaf:
        r[dst] = x ^ y;
        break;
      case 0x79:
        r[dst] = stack.readBigUInt64LE(Number(r[src]) + off);
        break;
      case 0x7a:
      case 0x7b:
        stack.writeBigUInt64LE(op === 0x7a ? word(BigInt(imm)) : r[src], Number(x) + off);
        break;
      case 0x72:
        stack[Number(x) + off] = imm & 255;
        break;
      case 0x73:
        stack[Number(x) + off] = Number(r[src] & 255n);
        break;
      case 0x15:
      case 0x1d:
        if (x === y) pc = target!;
        break;
      case 0x55:
      case 0x5d:
        if (x !== y) pc = target!;
        break;
      case 0x25:
      case 0x2d:
        if (x > y) pc = target!;
        break;
      case 0xb5:
      case 0xbd:
        if (x <= y) pc = target!;
        break;
      case JA:
        pc = target!;
        break;
      case EXIT:
        return [r.slice(0, 6), stack.toString("hex")];
      default:
        throw new Error("Unhandled test opcode " + op);
    }
  }
  throw new Error("Test program failed to exit");
}

describe("SBPF v3 native backend", () => {
  it("relocates forward calls, backward branches and wide literals in slots", () => {
    const code = [branch(4, CALL, 0, 1), branch(3, 0x15), branch(0), ins(EXIT), { ...ins(WIDE, 0, 0, -2), high: -1 }, ins(EXIT)];
    const raw = encode(code)!;
    expect(raw.readInt32LE(4)).toBe(3);
    expect(raw.readInt16LE(18)).toBe(-3);
    expect(encode(decode(raw)!)!).toEqual(raw);
    const next = rewrite(code).code;
    expect(next[next[0].target!].op).toBe(IMM);
    expect(next[1].op).toBe(0x55);
    expect(next[1].target).toBe(0);
    expect(decode(encode([branch(2), { ...ins(WIDE), high: 0 }, ins(EXIT)])!.fill(1, 2, 3))).toBeUndefined();
    expect(decode(raw.subarray(0, 40))).toBeUndefined();
  });

  it("preserves unsupported programs and refuses indirect calls or unknown opcodes", () => {
    const other = Buffer.alloc(64);
    expect(nativeV3(other).binary).toBe(other);
    for (const op of [0x8d, 0xff, 0x00]) expect(decode(encode([ins(op), ins(EXIT)])!)).toBeUndefined();
    expect(decode(encode([ins(IMM, 10), ins(EXIT)])!)).toBeUndefined();
  });

  it("merges a dying source into a two-address temporary without changing a live source", () => {
    const code = [ins(MOV, 7, 6), ins(0x07, 7, 0, 1), ins(0x0f, 0, 7), ins(EXIT)];
    const r = rewrite(code);
    expect(r.counts.coalesced).toBeGreaterThan(0);
    expect(execute(r.code, 42)).toEqual(execute(code, 42));
    code.splice(3, 0, ins(0x0f, 2, 6));
    expect(execute(rewrite(code).code, 42)).toEqual(execute(code, 42));
  });

  it("forwards stack words only when every byte is still known", () => {
    const base = [ins(0x7b, 10, 1, 0, -16), ins(0x79, 0, 10, 0, -16), ins(EXIT)];
    expect(rewrite(base).counts.forwarded).toBe(1);
    for (const i of [ins(0x73, 10, 2, 0, -9), ins(0x7b, 3, 1), ins(CALL, 0, 0, 123)]) {
      const code = [base[0], i, ...base.slice(1)];
      expect(rewrite(code).counts.forwarded).toBe(0);
    }
    const joined = [branch(2, 0x15), ...base];
    expect(rewrite(joined).counts.forwarded).toBe(0);
  });

  it("keeps loop-carried values live and invalidates the stack at a back edge", () => {
    const code = [
      ins(IMM, 6, 0, 16),
      ins(0x7b, 10, 1, 0, -8),
      ins(0x79, 7, 10, 0, -8),
      ins(MOV, 8, 7),
      ins(0x0f, 8, 6),
      ins(0x7b, 10, 8, 0, -8),
      ins(0x07, 6, 0, -1),
      branch(2, 0x55, 6),
      ins(0x79, 0, 10, 0, -8),
      ins(EXIT),
    ];
    const r = rewrite(code);
    expect(r.code.length).toBeLessThan(code.length);
    expect(execute(r.code, 33)).toEqual(execute(code, 33));
  });

  it("keeps syscall IDs intact when folding a direct syscall wrapper", () => {
    const code = [branch(2, CALL, 0, 1), ins(EXIT), ins(CALL, 0, 0, -345), ins(EXIT)];
    const r = rewrite(code);
    expect(r.counts.thunks).toBe(1);
    expect(encode(r.code)).toEqual(encode(code.slice(2)));
  });

  it("agrees with the original registers and stack on randomized blocks", () => {
    let state = 117;
    const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
    const reg = () => random() % 10;
    for (let trial = 0; trial < 3000; trial++) {
      const program: Instruction[] = [];
      for (let pc = 0; pc < 36; pc++) {
        const a = reg(),
          b = reg(),
          offset = -8 * (1 + (random() % 8));
        const imm = random() | 0;
        const op = [MOV, MOV, IMM, 0x07, 0x0f, 0x1f, 0x2f, 0xaf, 0x79, 0x7b, 0x73, 0x1d, 0x5d, 0x2d, JA, WIDE][(random() >>> 16) % 16];
        if (op === WIDE) program.push({ ...ins(WIDE, a, 0, imm), high: trial % 3 === 0 ? imm >> 31 : 0 });
        else if (op === 0x79) program.push(ins(op, a, 10, 0, offset));
        else if (op === 0x7b || op === 0x73) program.push(ins(op, 10, b, 0, offset));
        else if ([JA, 0x1d, 0x5d, 0x2d].includes(op)) program.push(branch(Math.min(36, pc + 1 + (random() % 6)), op, op === JA ? 0 : a, op === JA ? 0 : b));
        else program.push(op === IMM || op === 0x07 ? ins(op, a, 0, imm) : ins(op, a, b));
      }
      program.push(ins(EXIT));
      const r = rewrite(program);
      expect(execute(r.code, trial), `trial ${trial}`).toEqual(execute(program, trial));
    }
  });
});
