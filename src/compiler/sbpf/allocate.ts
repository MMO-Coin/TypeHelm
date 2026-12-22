import { CALL, EXIT, JA, MOV, jump, readsDst, readsSrc, writes, type Instruction } from "./isa.js";

const ALL = 0x3ff;
export interface Flow {
  heads: Uint8Array;
  after: Uint16Array;
}

/** Calls are allocation barriers. Keep all caller registers at calls and all
 * possible result registers at returns. r6..r9 are restored by the VM. */
export function flow(code: Instruction[], directEntry = false): Flow {
  const n = code.length,
    heads = new Uint8Array(n + 1),
    after = new Uint16Array(n);
  const before = new Uint16Array(n),
    uses = new Uint16Array(n),
    defs = new Uint16Array(n);
  const parents = new Map<number, number[]>();
  // The direct emitter appends its helpers after the entry body. Mark
  // only normal control flow from the entry. Calls have their own ABI.
  const body = new Uint8Array(n);
  if (directEntry) {
    const todo = [0];
    while (todo.length) {
      const p = todo.pop()!;
      if (body[p] || p >= n) continue;
      body[p] = 1;
      const i = code[p];
      if (jump(i.op) && i.target !== undefined) todo.push(i.target);
      if (i.op !== JA && i.op !== EXIT) todo.push(p + 1);
    }
  }
  heads[0] = heads[n] = 1;
  for (let p = 0; p < n; p++) {
    const i = code[p];
    if (i.target !== undefined) {
      heads[i.target] = 1;
      if (i.op !== CALL) {
        let list = parents.get(i.target);
        if (!list) parents.set(i.target, (list = []));
        list.push(p);
      }
    }
    if (jump(i.op) || i.op === CALL || i.op === EXIT) heads[p + 1] = 1;
    if (i.op === CALL || i.op === EXIT) heads[p] = 1;
    uses[p] = i.op === CALL ? ALL : i.op === EXIT ? 0x3f : (readsDst(i.op) ? 1 << i.dst : 0) | (readsSrc(i.op) ? 1 << i.src : 0);
    defs[p] = writes(i.op) ? 1 << i.dst : 0;
    if (body[p] && i.op === EXIT) uses[p] = 1;
    if (body[p] && i.op === CALL) {
      uses[p] = i.src === 1 ? 0x1e : 0x3e;
      // A normalized product helper starts with r0 *= r1. Inlining the
      // outer pair makes this an entry call with a live r0 argument.
      const first = i.src === 1 && i.target !== undefined ? code[i.target] : undefined;
      if (first?.op === 0x2f && first.dst === 0) uses[p] |= 1;
      defs[p] = 0x3f;
    }
  }
  const pending = code.map((_, p) => p);
  while (pending.length) {
    const p = pending.pop()!,
      i = code[p];
    const fall = i.op !== EXIT && i.op !== JA;
    after[p] = (fall ? before[p + 1] : 0) | (jump(i.op) ? before[i.target!] : 0);
    const live = uses[p] | (after[p] & ~defs[p]);
    if (before[p] === live) continue;
    before[p] = live;
    if (p && code[p - 1].op !== EXIT && code[p - 1].op !== JA) pending.push(p - 1);
    for (const edge of parents.get(p) ?? []) pending.push(edge);
  }
  return { heads, after };
}

interface Range {
  first: number;
  last: number;
  original: number;
  reg: number;
  hint?: Range;
  preferred?: number;
}

/** Local linear scan. Reads precede writes in a slot. Two-address operations
 * extend the same interval. Pin block inputs, live outputs and the frame
 * pointer. If a coloring would spill, retain the original block. */
function color(code: Instruction[], start: number, end: number, live: number): number {
  const ranges: Range[] = [],
    current: Range[] = [],
    destinations: Range[] = [],
    sources: Range[] = [];
  function define(original: number, first: number): Range {
    const r = { original, first, last: first, reg: first < 0 ? original : -1 };
    ranges.push(r);
    return (current[original] = r);
  }
  for (let r = 0; r <= 10; r++) define(r, -1);
  for (let p = start; p < end; p++) {
    const i = code[p],
      slot = 2 * (p - start);
    if (readsSrc(i.op)) {
      const r = current[i.src];
      r.last = slot;
      sources[p - start] = r;
    }
    if (readsDst(i.op)) {
      const r = current[i.dst];
      r.last = slot + (writes(i.op) ? 1 : 0);
      destinations[p - start] = r;
    } else if (writes(i.op)) {
      const r = define(i.dst, slot + 1);
      if (i.op === MOV) r.hint = sources[p - start];
      destinations[p - start] = r;
    }
  }
  for (let r = 0; r < 10; r++)
    if (live & (1 << r)) {
      current[r].last = 2 * (end - start);
      current[r].reg = r;
    }
  const until = new Array<number>(10).fill(-1),
    reserved = new Array<number>(10).fill(Infinity);
  for (const r of ranges) {
    if (r.original === 10) continue;
    if (r.first < 0) until[r.reg] = r.last;
    else if (r.reg >= 0) {
      reserved[r.reg] = r.first;
      // A final copy into a pinned output can disappear if the producer
      // uses that register from its definition through the last read.
      if (r.hint && r.hint.last < r.first) r.hint.preferred = r.reg;
    }
  }
  let copies = 0;
  for (const r of ranges) {
    if (r.first < 0) continue;
    if (r.reg < 0) {
      const free = (k: number) => k >= 0 && k < 10 && until[k] < r.first && reserved[k] > r.last;
      const hint = r.hint?.reg ?? -1;
      const preferred = r.preferred ?? -1;
      r.reg = free(hint) ? hint : free(preferred) ? preferred : free(r.original) ? r.original : until.findIndex((_, k) => free(k));
      if (r.reg < 0) return 0;
    }
    if (until[r.reg] >= r.first) return 0;
    until[r.reg] = r.last;
    if (r.hint?.reg === r.reg) copies++;
  }
  if (!copies) return 0;
  for (let p = start; p < end; p++) {
    const dst = destinations[p - start],
      src = sources[p - start];
    if (dst) code[p].dst = dst.reg;
    if (src) code[p].src = src.reg;
  }
  return copies;
}

export function allocate(code: Instruction[], cfg: Flow): number {
  let copies = 0;
  for (let start = 0; start < code.length;) {
    let end = start + 1;
    while (!cfg.heads[end]) end++;
    if (end - start > 1 && code[start].op !== CALL && code[start].op !== EXIT) copies += color(code, start, end, cfg.after[end - 1]);
    start = end;
  }
  return copies;
}
