import { CALL, EXIT, IMM, JA, MOV, WIDE, type Instruction } from "./isa.js";
import { flow } from "./allocate.js";
import { executable } from "./executable.js";

// A refused lowering discards the entire in-memory program. Compiler bugs
// still propagate, even when the host has a working LLVM installation.
export class Unsupported extends Error {}
export function check(ok: unknown): asserts ok {
  if (!ok) throw new Unsupported();
}

// Follow both the call edge and the continuation of each internal call.
// Instruction indices are remapped before wide literals expand into slots.
function reachable(code: Instruction[]) {
  const live = new Set<number>();
  const work = [0];
  while (work.length) {
    const p = work.pop()!;
    if (live.has(p)) continue;
    const i = code[p];
    check(i);
    live.add(p);
    if (i.target !== undefined) work.push(i.target);
    if (i.op !== EXIT && i.op !== JA) work.push(p + 1);
  }
  const positions = new Map<number, number>();
  const kept = code.filter((_, p) => {
    if (!live.has(p)) return false;
    positions.set(p, positions.size);
    return true;
  });
  for (const i of kept) if (i.target !== undefined) i.target = positions.get(i.target)!;
  return kept;
}

export function assembler(compact: boolean, reduce = false, specialize = false) {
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
    // MOV32 zero-extends. MOV64 sign-extends its signed immediate.
    if (n <= 0x7fffffffn || (specialize && n === BigInt.asUintN(64, BigInt(low)))) ins(IMM, reg, 0, low);
    else if (specialize && n <= 0xffffffffn) ins(0xb4, reg, 0, low);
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
  let pair: { call: Instruction; begin: number; end: number } | undefined;
  function inlinePair(call: Instruction, begin: number, end: number) {
    pair = { call, begin, end };
  }
  function finish(trim = false, small = false, preferShort = false) {
    const tails = new Map<string, number>();
    const messages = new Map<string, number>();
    for (const { status, message, branches } of errors.values()) {
      bind(...branches);
      if (!compact) {
        const text = Buffer.from(message);
        const address = messages.get(message) ?? constant(text);
        ins(IMM, 1, 0, address);
        if (reduce) {
          messages.set(message, address);
          // Only the address varies for a matching byte length and status.
          const key = status + " " + text.length;
          const tail = tails.get(key);
          if (tail !== undefined) {
            ins(JA).target = tail;
            continue;
          }
          tails.set(key, code.length);
        }
        ins(IMM, 2, 0, text.length);
        ins(CALL, 0, 0, 0x207559bd); // sol_log_
      }
      ins(IMM, 0, 0, status);
      ins(EXIT);
    }
    if (small) shareReturns(code, preferShort);
    if (pair) splicePair(code, pair.call, pair.begin, pair.end);
    if (trim) foldBranches(code);
    return executable(reduce ? reachable(code) : code, data);
  }
  return { code, inlinePair, ins, literal, fraction, bind, reserve, ptr, constant, fail, finish, hasConstants: () => data.length > 8 };
}
export type Assembler = ReturnType<typeof assembler>;

// For size-sensitive builds share straight-line output tails. Only move
// independent, aligned stores on one base. A label inside a run makes
// its order observable, so stop there. Every shared tail ends in EXIT
// and costs at most one extra jump, including backward references.
function shareReturns(code: Instruction[], preferShort: boolean) {
  const labels = new Set(code.map((i) => i.target));
  const runs: { begin: number; keys: string[] }[] = [];
  const frequency = new Map<string, number>();
  const key = (i: Instruction) => [i.op, i.dst, i.src, i.imm, i.off].join(",");
  for (let end = 1; end < code.length; end++) {
    const zero = code[end - 1];
    if (code[end].op !== EXIT || zero.op !== IMM || zero.dst !== 0 || zero.imm !== 0) continue;
    let begin = end - 1;
    const seen = new Set<number>();
    while (begin > 0 && !labels.has(begin) && seen.size < 32) {
      const i = code[begin - 1];
      if ((i.op !== 0x7a && i.op !== 0x7b) || i.off % 8 || seen.has(i.off) || (seen.size && i.dst !== code[begin].dst)) break;
      seen.add(i.off);
      begin--;
      frequency.set(key(i), (frequency.get(key(i)) ?? 0) + 1);
    }
    if (seen.size) runs.push({ begin, keys: code.slice(begin, end - 1).map(key) });
  }
  // Put common stores next to the return. Prefer the longest useful
  // suffix as the jump destination and never chain through another jump.
  const count = new Map<string, number>();
  for (const { begin, keys } of runs) {
    const stores = code.slice(begin, begin + keys.length).sort((a, b) => frequency.get(key(a))! - frequency.get(key(b))! || a.off - b.off);
    let suffix = "";
    for (let j = keys.length - 1; j >= 0; j--) {
      code[begin + j] = stores[j];
      suffix += key(stores[j]) + ";";
      keys[j] = suffix;
      count.set(suffix, (count.get(suffix) ?? 0) + 1);
    }
  }
  const score = (run: (typeof runs)[number]) => run.keys.reduce((n, k) => n + count.get(k)!, 0);
  const tails = new Map<string, number>();
  // Give a straight-line arm the fallthrough return. In the absence
  // of a helper call or an internal branch, a jump would be a fixed
  // surcharge on every successful execution of that arm.
  const linear = new Set<number>();
  if (preferShort) {
    let start = 0;
    for (const { begin, keys } of runs) {
      let straight = true;
      for (let p = start; p < begin; p++) {
        const i = code[p];
        if (i.op === CALL || i.op === JA || (i.target !== undefined && i.target > p && i.target < begin)) straight = false;
      }
      if (straight) linear.add(begin);
      start = begin + keys.length + 2;
    }
  }
  for (const { begin, keys } of runs.sort((a, b) => Number(linear.has(b.begin)) - Number(linear.has(a.begin)) || score(b) - score(a))) {
    const j = keys.findIndex((k) => tails.has(k));
    if (j < 0) keys.forEach((k, i) => tails.set(k, begin + i));
    else code[begin + j] = { op: JA, dst: 0, src: 0, imm: 0, off: 0, target: tails.get(keys[j])! };
  }
}

// When a branch skips an assignment and a jump, look for the same
// assignment at the end of the alternative. Inverting the branch then
// shares the assignment without adding a jump on either path. Other
// incoming edges keep their original destinations until reachability.
function foldBranches(code: Instruction[]) {
  const inverse = [0, 5, 11, 10, 0, 1, 13, 12, 0, 0, 3, 2, 7, 6];
  const labels = new Set(code.map((i) => i.target));
  const drop = new Set<number>();
  for (let p = 0; p + 3 < code.length; p++) {
    const i = code[p],
      store = code[p + 1],
      skip = code[p + 2];
    if (i.target !== p + 3 || (i.op & 7) !== 5 || !inverse[i.op >> 4] || skip.op !== JA || skip.target === undefined || skip.target <= p + 3) continue;
    if (store.op !== IMM && store.op !== MOV && store.op !== 0x7a && store.op !== 0x7b) continue;
    const tail = code[skip.target - 1];
    if (store.op !== tail.op || store.dst !== tail.dst || store.src !== tail.src || store.off !== tail.off || store.imm !== tail.imm) continue;
    // Redirect the skipped edge to the shared instruction and turn
    // the old fallthrough into the original taken path.
    if (labels.has(p + 1) || labels.has(p + 2)) continue;
    i.op = (inverse[i.op >> 4] << 4) | (i.op & 15);
    i.target = skip.target - 1;
    labels.add(i.target);
    drop.add(p + 1);
    drop.add(p + 2);
    p += 2;
  }
  if (!drop.size) return;
  const offsets: number[] = [];
  let n = 0;
  for (let p = 0; p < code.length; p++) {
    offsets[p] = n;
    if (!drop.has(p)) code[n++] = code[p];
  }
  code.length = n;
  for (const i of code) if (i.target !== undefined) i.target = offsets[i.target];
}

// A single pair helper can run in its caller when all three scratch
// registers are dead there. Keep the nested division calls in their own
// frames. Relocate every edge, including branches into the continuation.
function splicePair(code: Instruction[], call: Instruction, begin: number, end: number) {
  const at = code.indexOf(call);
  if (at < 0 || at + 1 >= begin || call.target !== begin || code[end - 1]?.op !== EXIT) return;
  if (flow(code, true).after[at] & 0x380) return;
  const body = code.slice(begin, end);
  for (const i of body) {
    if (i.op === EXIT) {
      i.op = JA;
      i.target = at + 1;
    }
  }
  const next = [...code.slice(0, at), ...body.slice(0, -1), ...code.slice(at + 1, begin), ...code.slice(end)];
  const positions = new Map(next.map((i, p) => [i, p]));
  positions.set(call, at);
  positions.set(body.at(-1)!, at + body.length - 1);
  for (const i of next) if (i.target !== undefined) i.target = positions.get(code[i.target])!;
  code.splice(0, code.length, ...next);
}
