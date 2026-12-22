import { CALL, EXIT, JA, MOV, IMM, WIDE, jump, load, store, readsSrc, readsDst, writes, type Instruction } from "./isa.js";
import { allocate, flow } from "./allocate.js";

export interface Counts {
  coalesced: number;
  fused: number;
  narrowed: number;
  forwarded: number;
  thunks: number;
}

// A failed comparison cannot be taken a second time on a straight
// fallthrough path if neither operand changed. Include register copies
// in the proof and discard facts at every label, call or unconditional exit.
function repeatedGuards(code: Instruction[], drop: Uint8Array) {
  const labels = new Set(code.map((i) => i.target));
  const regs = Array.from({ length: 11 }, (_, i) => i);
  let next = regs.length;
  const seen = new Set<string>();
  for (const [p, i] of code.entries()) {
    if (labels.has(p) || i.op === CALL || i.op === JA || i.op === EXIT) {
      seen.clear();
      for (let r = 0; r < regs.length; r++) regs[r] = next++;
    }
    if (jump(i.op) && i.op !== JA) {
      const key = i.op + ":" + regs[i.dst] + ":" + (readsSrc(i.op) ? regs[i.src] : i.imm);
      if (seen.has(key)) drop[p] = 1;
      seen.add(key);
    }
    if (writes(i.op)) regs[i.dst] = i.op === MOV ? regs[i.src] : next++;
  }
}

const bit = (r: number) => 1 << r;
const inverse = new Map([
  [1, 5],
  [5, 1],
  [2, 11],
  [11, 2],
  [3, 10],
  [10, 3],
  [6, 13],
  [13, 6],
  [7, 12],
  [12, 7],
]);
function setMove(i: Instruction, src: number) {
  i.op = MOV;
  i.src = src;
  i.off = i.imm = 0;
}

/** Follow single-predecessor paths through guards. Each token identifies a
 * register value, independent of its physical location. No memory facts
 * survive a call, a join, or a possible aliasing write. */
function forward(code: Instruction[], counts: Counts) {
  const incoming = new Uint32Array(code.length + 1);
  incoming[0] = 1;
  for (const [p, i] of code.entries()) {
    if (i.target !== undefined) incoming[i.target]++;
    if (i.op !== JA && i.op !== EXIT) incoming[p + 1]++;
  }
  let token = 0;
  const fresh = () => ({ regs: Array.from({ length: 11 }, () => ++token), words: new Map<number, number>() });
  let state = fresh();
  const paths = new Map<number, typeof state>();
  for (const [p, i] of code.entries()) {
    if (incoming[p] !== 1 || (p && [JA, EXIT, CALL].includes(code[p - 1].op))) state = paths.get(p) ?? fresh();
    paths.delete(p);
    if (i.op === CALL || i.op === EXIT) continue;
    const { regs, words } = state;
    // Prefer the lowest register already holding the value. Leave destructive
    // destinations tied to their original inputs until interval allocation.
    if (readsSrc(i.op)) i.src = regs.indexOf(regs[i.src]);
    if (readsDst(i.op) && !writes(i.op)) i.dst = regs.indexOf(regs[i.dst]);
    if (i.op === 0x79 && i.src === 10) {
      const src = regs.indexOf(words.get(i.off) ?? -1);
      if (src >= 0) {
        setMove(i, src);
        counts.forwarded++;
      }
    }
    if (writes(i.op)) {
      regs[i.dst] = i.op === MOV ? regs[i.src] : ++token;
      if (i.op === 0x79 && i.src === 10) words.set(i.off, regs[i.dst]);
    }
    if (store(i.op)) {
      if (i.dst !== 10) words.clear();
      else {
        const width = [4, 2, 1, 8][(i.op >> 3) & 3];
        for (const slot of words.keys()) if (i.off < slot + 8 && i.off + width > slot) words.delete(slot);
        if (i.op === 0x7b) words.set(i.off, regs[i.src]);
      }
    }
    if (i.target !== undefined && i.target > p && incoming[i.target] === 1) {
      paths.set(i.target, { regs: regs.slice(), words: new Map(words) });
    }
  }
}

function onePass(code: Instruction[], counts: Counts): Instruction[] {
  forward(code, counts);
  counts.coalesced += allocate(code, flow(code));
  const { heads, after } = flow(code);
  const labels = new Set(code.map((i) => i.target));
  const drop = new Uint8Array(code.length);
  for (let p = 0; p < code.length; p++) {
    const i = code[p],
      next = code[p + 1];
    // A linked address or literal that fits a sign-extended immediate needs one slot.
    if (i.op === WIDE && i.high === i.imm >> 31) {
      i.op = IMM;
      delete i.high;
      counts.narrowed++;
    }
    if (i.op === CALL && i.target !== undefined) {
      const target = code[i.target];
      if (target.op === CALL && target.src === 0 && code[i.target + 1]?.op === EXIT) {
        i.imm = target.imm;
        i.src = 0;
        delete i.target;
        counts.thunks++;
      }
    }
    if (jump(i.op)) {
      const dest = code[i.target!];
      if (dest.op === JA && dest.target !== p && dest.target !== i.target) {
        i.target = dest.target;
        counts.fused++;
      }
      if (i.target === p + 1) {
        drop[p] = 1;
        counts.fused++;
        continue;
      }
      if (i.op === JA && code[i.target!].op === EXIT) {
        code[p] = { op: EXIT, dst: 0, src: 0, off: 0, imm: 0 };
        counts.fused++;
        continue;
      }
      const inv = inverse.get(i.op >> 4);
      if (inv && i.target === p + 2 && next?.op === JA && !labels.has(p + 1) && next.target !== p) {
        i.op = (inv << 4) | (i.op & 15);
        i.target = next.target;
        drop[p + 1] = 1;
        counts.fused++;
        p++;
        continue;
      }
    }
    if ((i.op === MOV && i.dst === i.src) || ((i.op === MOV || i.op === IMM) && !(after[p] & bit(i.dst)))) {
      drop[p] = 1;
      continue;
    }
    if (!next || heads[p + 1]) continue;
    const dead = !(after[p + 1] & bit(i.dst));
    // Fold a temporary into the following memory or comparison instruction.
    if (i.op === IMM && dead && store(next.op) && next.op & 1 && next.src === i.dst && next.dst !== i.dst) {
      next.op &= ~1;
      next.src = 0;
      next.imm = i.imm;
    } else if (i.op === IMM && dead && jump(next.op) && next.op & 8 && next.src === i.dst && next.dst !== i.dst) {
      next.op &= ~8;
      next.src = 0;
      next.imm = i.imm;
    } else if (i.op === MOV && load(next.op) && next.src === i.dst && (dead || next.dst === i.dst)) {
      next.src = i.src;
    } else if (
      i.op === 0x07 &&
      load(next.op) &&
      next.src === i.dst &&
      (dead || next.dst === i.dst) &&
      i.imm + next.off >= -32768 &&
      i.imm + next.off <= 32767
    ) {
      next.off += i.imm;
    } else continue;
    drop[p] = 1;
    counts.fused++;
  }
  return compact(code, drop);
}

/** Follow both arms, including direct calls. Targets on removed copies
 * or unconditional fall-throughs name the next surviving instruction. */
function compact(code: Instruction[], drop: Uint8Array): Instruction[] {
  const seen = new Uint8Array(code.length),
    pending = [0];
  while (pending.length) {
    const p = pending.pop()!;
    if (p >= code.length || seen[p]) continue;
    seen[p] = 1;
    const i = code[p];
    if (!drop[p] && i.target !== undefined) pending.push(i.target);
    if (drop[p] || (i.op !== JA && i.op !== EXIT)) pending.push(p + 1);
  }
  const index = new Uint32Array(code.length);
  const result: Instruction[] = [];
  for (const [p, i] of code.entries()) {
    index[p] = result.length;
    if (seen[p] && !drop[p]) result.push(i);
  }
  for (const i of result) if (i.target !== undefined) i.target = index[i.target];
  return result;
}

export function optimize(code: Instruction[], counts: Counts, directEntry = false): Instruction[] {
  for (let round = 0; round < 4; round++) {
    const old = code.length;
    code = onePass(code, counts);
    if (code.length === old) break;
  }
  if (directEntry) {
    const { after } = flow(code, true);
    const drop = new Uint8Array(code.length);
    repeatedGuards(code, drop);
    for (const [p, i] of code.entries()) {
      if ((i.op === MOV || i.op === IMM) && !(after[p] & bit(i.dst))) drop[p] = 1;
    }
    code = compact(code, drop);
  }
  return code;
}
