import { CALL, EXIT, IMM, JA, MOV, WIDE, jump, readsDst, readsSrc, writes, type Instruction } from "./isa.js";

// This pass runs on the direct emitter's acyclic body, before arithmetic
// subroutines and error exits are appended. Only compiler-private words can
// become registers. Account pointers, CPI buffers and return data stay put.
export function liveRegisters(code: Instruction[], start: number, pack = false, bodyCalls = false) {
  const live = new Uint16Array(code.length + 1);
  const busy = new Uint16Array(code.length);
  for (let p = code.length - 1; p >= start; p--) {
    const i = code[p];
    const after = (i.op === EXIT || i.op === JA ? 0 : live[p + 1]) | (i.target === undefined ? 0 : live[i.target]);
    // A CPI takes r1..r5 and returns r0. Internal math routines may
    // also read r0, so keep their full input mask.
    // Before math helpers are appended, direct flow calls take at most
    // r1..r4 internally and r1..r5 for a syscall. Nested helpers can
    // consume r0 and must retain the conservative mask.
    const args = bodyCalls ? (i.src === 1 ? 0x1e : 0x3e) : pack && i.src === 0 && i.imm === (0xa22b9c85 | 0) ? 0x3e : 0x3f;
    const uses = i.op === CALL ? args : i.op === EXIT ? 1 : (readsDst(i.op) ? 1 << i.dst : 0) | (readsSrc(i.op) ? 1 << i.src : 0);
    const defs = i.op === CALL ? 0x3f : writes(i.op) ? 1 << i.dst : 0;
    live[p] = uses | (after & ~defs);
    busy[p] = after | defs;
  }
  return { live, busy };
}

export function promote(code: Instruction[], start: number, words: Set<number>, pack = false, foldedInput = false) {
  // A canonical PDA search has a back edge. Optimize only the acyclic
  // suffix, provided no branch enters the middle of it. Earlier slots
  // may already have a value at entry and must retain their addresses.
  const body = start;
  for (let p = body; p < code.length; p++) {
    const target = code[p].target;
    if (target !== undefined && target <= p) start = p + 1;
  }
  for (let p = body; p < start; p++) {
    const i = code[p];
    if (i.target !== undefined && i.target > start) start = i.target;
    if (i.src === 10 || i.dst === 10) words.delete(i.off);
  }
  const refs = new Map<number, number[]>();
  for (let p = start; p < code.length; p++) {
    const i = code[p];
    if (!words.has(i.off)) continue;
    if ((i.op === 0x79 && i.src === 10) || ((i.op === 0x7b || i.op === 0x7a) && i.dst === 10)) {
      let list = refs.get(i.off);
      if (!list) refs.set(i.off, (list = []));
      list.push(p);
    }
  }
  const { busy } = liveRegisters(code, start, pack);
  // With raw argument offsets folded into r6, r7 is free across calls.
  const candidates = pack && foldedInput ? [9, 8, 7, 6, 5, 4, 3, 2, 1, 0] : [9, 8, 6, 5, 4, 3, 2, 1, 0];
  // Prefer frequently read locals with short lifetimes. A register is
  // available only if every successor can keep it until the next definition.
  const weight = (r: number[]) => r.length / Math.sqrt(1 + r[r.length - 1] - r[0]);
  const needed = new Uint8Array(code.length + 1);
  for (const [offset, positions] of [...refs].sort((a, b) => weight(b[1]) - weight(a[1]))) {
    const first = positions[0],
      last = positions.at(-1)!;
    needed.fill(0, first, last + 2);
    let blocked = 0;
    const points: number[] = [];
    for (let p = last; p >= first; p--) {
      const i = code[p];
      const read = i.op === 0x79 && i.src === 10 && i.off === offset;
      const write = (i.op === 0x7a || i.op === 0x7b) && i.dst === 10 && i.off === offset;
      const after = (i.op === EXIT || i.op === JA ? 0 : needed[p + 1]) | (i.target !== undefined && i.target <= last ? needed[i.target] : 0);
      needed[p] = read ? 1 : write ? 0 : after;
      if (write && !after) {
        // The assignment itself is dead. Keep evaluation and error checks.
        Object.assign(i, { op: MOV, dst: 0, src: 0, imm: 0, off: 0 });
      } else if (after) {
        points.push(p);
        blocked |= busy[p];
      }
    }
    if (needed[first] || !points.length) continue;
    const r = candidates.find((x) => !(blocked & (1 << x)));
    if (r === undefined) continue;
    for (const p of points) busy[p] |= 1 << r;
    for (const p of positions) {
      const i = code[p];
      if (i.op === MOV) continue;
      if (i.op === 0x79) Object.assign(i, { op: MOV, src: r, off: 0 });
      else Object.assign(i, { op: i.op === 0x7a ? IMM : MOV, dst: r, off: 0 });
    }
  }
  eliminateCopies(code, start, pack);
}

// A non-destructive use of a copy can read the original register until
// either value changes. Never carry a copy across a join or a call.
function eliminateCopies(code: Instruction[], start: number, pack: boolean) {
  const labels = new Set(code.map((i) => i.target));
  if (pack && code.some((i) => i.op === CALL && i.src === 0 && i.imm === (0xa22b9c85 | 0))) {
    const { live } = liveRegisters(code, start);
    // The final CPI use of an account pointer can advance the pointer
    // itself. Stop at every join, call or branch. The temporary must
    // die here as well, before any other instruction reads its value.
    for (let p = start; p < code.length; p++) {
      const copy = code[p];
      if (copy.op !== MOV || copy.src !== 6 || copy.dst !== 2 || live[p + 1] & (1 << 6)) continue;
      let end = p + 1;
      while (end < code.length && !labels.has(end)) {
        const i = code[end];
        if (i.op === CALL || i.op === EXIT || jump(i.op) || i.dst === 6 || i.src === 6) break;
        if (writes(i.op) && i.dst === 2 && i.op !== 0x07) break;
        end++;
      }
      if (live[end] & (1 << 2)) continue;
      for (let j = p + 1; j < end; j++) {
        const i = code[j];
        if (i.dst === 2 && readsDst(i.op)) i.dst = 6;
        if (i.src === 2 && readsSrc(i.op)) i.src = 6;
      }
      // Copy elimination below removes the identity and remaps jumps.
      copy.dst = 6;
    }
  }
  const same = new Map<number, number>();
  for (let p = start; p < code.length; p++) {
    const i = code[p];
    if (labels.has(p) || i.op === CALL || i.op === EXIT || i.op === JA) same.clear();
    if (readsSrc(i.op)) i.src = same.get(i.src) ?? i.src;
    if (readsDst(i.op) && !writes(i.op)) i.dst = same.get(i.dst) ?? i.dst;
    if (writes(i.op)) {
      for (const [dst, src] of same) if (dst === i.dst || src === i.dst) same.delete(dst);
      if (i.op === MOV) same.set(i.dst, i.src);
    }
  }
  const { live } = liveRegisters(code, start, pack);
  const index = new Map<number, number>();
  let n = start;
  for (let p = start; p < code.length; p++) {
    const i = code[p];
    index.set(p, n);
    if (i.op === MOV && i.src === i.dst) continue;
    if ((i.op === MOV || i.op === IMM || i.op === WIDE) && !(live[p + 1] & (1 << i.dst))) continue;
    code[n++] = i;
  }
  index.set(code.length, n);
  code.length = n;
  for (const i of code) if (i.target !== undefined && i.target >= start) i.target = index.get(i.target)!;
}
