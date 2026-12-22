import { liveRegisters } from "./promote.js";
import { jump, store, load, CALL, EXIT, IMM, JA, MOV, WIDE, alu, readsDst, readsSrc, writes, type Instruction } from "./isa.js";

// Optimize one forward-only region ending in a return. Each write gets a
// name. At a join, incoming names must agree on a physical register, but
// only expressions available from every predecessor can be reused.
type State = { regs: number[]; available: Map<string, number> };
type Step = {
  op: number;
  dst?: number;
  src?: number;
  result?: number;
  before: number[];
  after: number[];
  edges: number[];
  joins: Map<number, number>;
  live: Set<number>;
  keep: boolean;
};

function plan(code: Instruction[], start: number, end: number, input: number, window: number, output?: number) {
  const steps: Step[] = [];
  const incoming = new Map<number, { from: number; state: State }[]>();
  const original: number[] = [],
    fixed: number[] = [],
    parent: number[] = [];
  const conflicts: Set<number>[] = [];
  function define(r: number, pin = false) {
    const n = parent.length;
    parent.push(n);
    original.push(r);
    fixed.push(pin ? r : -1);
    conflicts.push(new Set());
    return n;
  }
  function root(n: number): number {
    return parent[n] === n ? n : (parent[n] = root(parent[n]));
  }
  const links: [number, number][] = [];
  const identity: number[] = [];
  function constrain(n: number, r: number) {
    if (fixed[n] !== -1 && fixed[n] !== r) return false;
    fixed[n] = r;
    return true;
  }
  const initial = Array.from({ length: 11 }, (_, r) => define(r, true));
  const at: number[] = [];
  let state: State = { regs: initial, available: new Map() };
  for (let p = start; p < end; p++) {
    const i = code[p];
    const prev = incoming.get(p);
    if (p > start) {
      if (!prev) return;
      state = { regs: prev[0].state.regs.slice(), available: new Map(prev[0].state.available) };
      if (prev.length > 1) {
        for (let r = 0; r <= 10; r++) {
          if (prev.some((e) => e.state.regs[r] !== state.regs[r])) {
            const joined = define(r);
            for (const e of prev) {
              const source = e.state.regs[r];
              steps[e.from].joins.set(joined, source);
            }
            state.regs[r] = joined;
          }
        }
        for (const [k, v] of state.available) if (prev.some((e) => e.state.available.get(k) !== v)) state.available.delete(k);
      }
      incoming.delete(p);
    }
    const { regs, available } = state;
    const s: Step = { op: i.op, before: [], after: [], edges: [], joins: new Map(), live: new Set(), keep: true };
    steps.push(s);
    if (i.op === CALL) {
      available.clear();
      for (let r = 0; r < 6; r++) {
        if (!constrain(regs[r], r)) return;
        s.before.push(regs[r]);
        s.after.push((regs[r] = define(r, true)));
      }
    } else if (i.op === EXIT) {
      if (!constrain(regs[0], 0)) return;
      s.before.push(regs[0]);
    } else {
      if (readsDst(i.op)) s.dst = regs[i.dst];
      if (readsSrc(i.op)) s.src = regs[i.src];
      if (writes(i.op)) {
        const keyOf = (n: number | undefined) => (n === undefined ? "" : (identity[n] ?? n));
        let key: string | undefined;
        // Settlement regions never cross a memory write or call.
        // Longer regions can cache only the immutable payload.
        if (output !== undefined && load(i.op)) key = ["read", i.op, keyOf(s.src), i.off].join("/");
        else if (i.op === 0x79 && i.src === (input ? 6 : 7) && i.off >= input && s.src === initial[i.src]) key = "arg" + i.off;
        else if (i.op === WIDE || i.op === IMM || i.op === 0xb4) key = [i.op, i.imm, i.high].join("/");
        else if (alu(i.op) && i.op !== MOV && window > 1) key = [i.op, keyOf(s.dst), keyOf(s.src), i.imm, i.off].join("/");
        const prior = key === undefined ? undefined : available.get(key);
        const id = define(i.dst);
        regs[i.dst] = s.result = id;
        at[id] = p;
        s.after.push(id);
        if (prior !== undefined && p - at[prior] <= window) {
          s.op = MOV;
          s.src = prior;
          s.dst = undefined;
        } else if (key !== undefined) available.set(key, id);
        if (s.op === MOV) identity[id] = identity[s.src!] ?? s.src!;
        if (s.dst !== undefined) {
          links.push([s.dst, id]);
          for (const [k, v] of available) if (v === s.dst) available.delete(k);
        }
      }
      if (s.dst !== undefined) s.before.push(s.dst);
      if (s.src !== undefined) s.before.push(s.src);
    }
    function edge(next: number) {
      const list = incoming.get(next) ?? [];
      list.push({ from: p - start, state });
      incoming.set(next, list);
      s.edges.push(next - start);
    }
    if (p + 1 === end && output !== undefined) {
      for (let r = 0; r <= 10; r++)
        if (output & (1 << r)) {
          if (!constrain(regs[r], r)) return;
          s.live.add(regs[r]);
        }
    } else if (i.op !== EXIT && i.op !== JA) edge(p + 1);
    if (i.target !== undefined) edge(i.target);
  }
  // A definition cannot share a register with a value surviving it.
  // Dead copies are removable. Keep all stores, calls and control edges.
  const clash = (a: number, b: number) => {
    // Copies can overlap while they name the same bits. A destructive
    // update defines a new identity and conflicts with any surviving copy.
    if ((identity[a] ?? a) !== (identity[b] ?? b)) {
      conflicts[a].add(b);
      conflicts[b].add(a);
    }
  };
  for (let p = steps.length - 1; p >= 0; p--) {
    const s = steps[p];
    for (const to of s.edges)
      for (const n of steps[to].live) {
        const src = s.joins.get(n);
        if (src !== undefined) links.push([n, src]);
        s.live.add(src ?? n);
      }
    if (
      s.result !== undefined &&
      !s.live.has(s.result) &&
      ([MOV, IMM, WIDE, 0xb4].includes(s.op) || (output === undefined && s.op === 0x79 && s.src === initial[input ? 6 : 7] && code[start + p].off >= input))
    ) {
      s.keep = false;
      continue;
    }
    for (const n of s.after) for (const other of s.live) clash(n, other);
    for (const n of s.after) s.live.delete(n);
    for (const n of s.before) s.live.add(n);
    if (s.live.size > 11) return;
  }
  for (const n of steps[0].live) for (const other of steps[0].live) clash(n, other);
  function join(a: number, b: number) {
    a = root(a);
    b = root(b);
    if (a === b) return true;
    if (fixed[a] >= 0 && fixed[b] >= 0 && fixed[a] !== fixed[b]) return false;
    if (conflicts[a].has(b)) return false;
    if (conflicts[a].size < conflicts[b].size) [a, b] = [b, a];
    parent[b] = a;
    fixed[a] = Math.max(fixed[a], fixed[b]);
    for (const neighbor of conflicts[b]) {
      conflicts[neighbor].delete(b);
      conflicts[neighbor].add(a);
      conflicts[a].add(neighbor);
    }
    return true;
  }
  for (const [a, b] of links) if (!join(a, b)) return;
  // Coalesce copies only when the sources cannot interfere, including
  // alternate paths where a pinned register has another live value.
  for (const s of steps)
    if (s.keep && s.op === MOV) {
      const a = root(s.src!),
        b = root(s.result!);
      if (fixed[a] === 10 || fixed[b] === 10) continue;
      if (fixed[a] >= 0 && [...conflicts[b]].some((n) => fixed[n] === fixed[a])) continue;
      if (fixed[b] >= 0 && [...conflicts[a]].some((n) => fixed[n] === fixed[b])) continue;
      join(a, b);
    }
  const regs = fixed.slice();
  const groups = parent.filter((n, i) => i === n).sort((a, b) => conflicts[b].size - conflicts[a].size);
  for (const n of groups) {
    const free = (r: number) => ![...conflicts[n]].some((m) => regs[m] === r);
    if (regs[n] === -1) regs[n] = [original[n], 9, 8, 7, 6, 5, 4, 3, 2, 1, 0].find((r) => r < 10 && free(r)) ?? -1;
    if (regs[n] < 0 || !free(regs[n])) return;
  }
  const reg = (n: number) => regs[root(n)];
  const changes = new Map<number, Partial<Instruction> | null>();
  let saved = 0;
  for (const [p, s] of steps.entries()) {
    const i = code[p + start];
    if (!s.keep || (s.op === MOV && reg(s.result!) === reg(s.src!))) {
      changes.set(p + start, null);
      saved += i.op === WIDE ? 2 : 1;
      continue;
    }
    const dst = s.result ?? s.dst;
    const change: Partial<Instruction> = {};
    if (dst !== undefined) change.dst = reg(dst);
    if (s.src !== undefined) change.src = reg(s.src);
    if (s.op !== i.op) {
      Object.assign(change, { op: MOV, off: 0, imm: 0, high: undefined });
      if (i.op === WIDE) saved++;
    }
    changes.set(p + start, change);
  }
  return { changes, saved };
}

// Fresh SBPF VMs initialize r0 to zero. Only the explicit entry profile
// uses this property. Keep r0 intact through one straight-line return.
// This runs on the acyclic raw body, before helpers and error exits.
export function preserveEntryZero(code: Instruction[]) {
  const end = code.findIndex((i) => i.op === EXIT);
  if (end < 1 || code[end - 1].op !== IMM || code[end - 1].dst !== 0 || code[end - 1].imm !== 0) return;
  const incoming = new Uint32Array(code.length);
  const rename = new Set<number>();
  const exits: number[] = [];
  let used = 0;
  for (const [p, i] of code.entries()) {
    if (i.target !== undefined) {
      if (i.target <= p || i.target <= end || i.target >= code.length) return;
      incoming[i.target]++;
      if (p < end) exits.push(i.target);
    }
    if (i.op !== JA && i.op !== EXIT && p + 1 < code.length) incoming[p + 1]++;
    if (p >= end) continue;
    if (i.op === CALL || i.op === JA) return;
    if (readsDst(i.op) || writes(i.op)) used |= 1 << i.dst;
    if (readsSrc(i.op)) used |= 1 << i.src;
    rename.add(p);
  }
  // A selector can still be live on the other side of a branch. Follow
  // just its single-predecessor uses. Never change an incoming join.
  const { live } = liveRegisters(code, 0, false, true);
  // A read of the incoming zero cannot move to an uninitialized scratch.
  if (live[0] & 1) return;
  while (exits.length) {
    const p = exits.pop()!;
    used |= live[p];
    if (!(live[p] & 1)) continue;
    const i = code[p];
    if (incoming[p] !== 1 || i.op === CALL || i.op === EXIT || (writes(i.op) && i.dst === 0)) return;
    if (writes(i.op)) used |= 1 << i.dst;
    rename.add(p);
    if (i.target !== undefined) exits.push(i.target);
    if (i.op !== JA && p + 1 < code.length) exits.push(p + 1);
  }
  const temp = [9, 8, 7, 6, 5, 4, 3, 2].find((r) => !(used & (1 << r)));
  if (!temp) return;
  for (const p of rename) {
    const i = code[p];
    if ((readsDst(i.op) || writes(i.op)) && i.dst === 0) i.dst = temp;
    if (readsSrc(i.op) && i.src === 0) i.src = temp;
  }
  code.splice(end - 1, 1);
  for (const i of code) if (i.target !== undefined) i.target--;
}

// Clean up copies and redundant unsigned guards after register allocation.
// Only inspect adjacent fallthrough instructions. An incoming edge at
// either use invalidates the proof, even if the edge itself is cold.
export function simplifyGuards(code: Instruction[], start: number) {
  const labels = new Set<number>();
  for (const [p, i] of code.entries()) {
    if (i.target === undefined) continue;
    labels.add(i.target);
    if (i.target <= p) start = Math.max(start, p + 1);
  }
  const { live } = liveRegisters(code, start, false, true);
  const drop = new Set<number>();
  for (let p = start; p + 1 < code.length; p++) {
    const x = code[p],
      y = code[p + 1],
      z = code[p + 2];
    if (x.op === MOV && !(live[p + 1] & (1 << x.dst))) {
      drop.add(p);
      continue;
    }
    if (labels.has(p + 1)) continue;
    if (z && !labels.has(p + 2) && z.op === 0xad && z.target === undefined) {
      // x - floor(x/d) is defined for every positive immediate divisor.
      if (y.op === 0x37 && y.imm > 0 && z.src === y.dst && z.dst !== y.dst) {
        if (x.op === MOV && x.dst === y.dst && x.src === z.dst) drop.add(p + 2);
        const w = code[p - 1];
        if (w && !labels.has(p) && x.op === 0x79 && w.op === 0x79 && w.src === 10 && x.src === 10 && x.off === w.off && w.dst === z.dst && x.dst === y.dst)
          drop.add(p + 2);
      }
      // The first branch already rejected b >= a. Copying a cannot
      // make a < b true, provided the copy didn't overwrite b.
      if (x.op === 0x3d && y.op === MOV && y.src === x.src && y.dst !== x.dst && (z.dst === y.dst || z.dst === x.src) && z.src === x.dst) drop.add(p + 2);
    }
    if (x.op !== MOV || drop.has(p) || live[p + 2] & (1 << x.dst) || (y.target !== undefined && live[y.target] & (1 << x.dst))) continue;
    if (y.op === 0x7b && y.src === x.dst && y.dst !== x.dst) {
      y.src = x.src;
      drop.add(p);
    } else if (jump(y.op) && y.op !== JA && readsSrc(y.op) && (y.src === x.dst || y.dst === x.dst)) {
      if (y.src === x.dst) y.src = x.src;
      if (y.dst === x.dst) y.dst = x.src;
      drop.add(p);
    }
  }
  const positions: number[] = [];
  let count = 0;
  for (const [p, i] of code.entries()) {
    positions.push(count);
    if (!drop.has(p)) code[count++] = i;
  }
  positions.push(count);
  code.length = count;
  for (const i of code) if (i.target !== undefined) i.target = positions[i.target];
}

// A weighted sum may destroy its inputs before a second, unweighted
// sum reloads them. Form the latter in a dead register before the first
// multiply. Only move wrapping adds, never a load or a checked branch.
export function reuseSum(code: Instruction[], start: number) {
  if (code.some((i, p) => i.target !== undefined && i.target <= p)) return;
  const { live } = liveRegisters(code, start);
  const entries = new Map<number, number>();
  for (const [p, i] of code.entries()) if (i.target !== undefined && !entries.has(i.target)) entries.set(i.target, p);
  const insert = new Map<number, Instruction[]>();
  const drop = new Set<number>();
  let begin = start;
  for (let p = start; p + 4 < code.length; p++) {
    const { op, src, dst } = code[p];
    if (op !== 0x79 || src !== 1 || dst === src) continue;
    const terms = [code[p].off];
    let end = p + 1;
    let temps = 0;
    while (end + 1 < code.length) {
      const x = code[end],
        y = code[end + 1];
      if (x.op !== 0x79 || x.src !== src || x.dst === src || x.dst === dst || y.op !== 0x0f || y.dst !== dst || y.src !== x.dst) break;
      terms.push(x.off);
      temps |= 1 << x.dst;
      end += 2;
    }
    if (terms.length < 3 || live[end] & temps) continue;
    // Track only values defined on every path. A jump may skip other
    // guards or clamps, but must never bypass one of the original loads.
    const regs = new Map<number, number>();
    let until = -1;
    for (let q = Math.max(begin, p - 64); q < p; q++) {
      const i = code[q];
      if ((entries.get(q) ?? q) < Math.max(begin, p - 64)) regs.clear();
      if (i.op === CALL || i.op === EXIT || store(i.op) || (writes(i.op) && i.dst === src)) regs.clear();
      if (i.target !== undefined && i.target <= p) until = Math.max(until, i.target);
      if (i.op === 0x27 && terms.every((off) => regs.has(off)) && until <= q) {
        const span = code.slice(q, end);
        if (span.some((x, j) => (j && entries.has(q + j)) || jump(x.op) || store(x.op) || x.op === EXIT || x.op === CALL || (writes(x.op) && x.dst === src)))
          break;
        const scratch = [0, 2, 3, 4, 5, 6, 7, 8, 9].find(
          (r) => !(live[q] & (1 << r)) && !span.some((x) => writes(x.op) && x.dst === r) && ![...regs.values()].includes(r),
        );
        if (scratch === undefined) break;
        insert.set(
          q,
          terms.map((off, j) => ({ op: j ? 0x0f : MOV, dst: scratch, src: regs.get(off)!, off: 0, imm: 0 })),
        );
        Object.assign(code[p], { op: MOV, src: scratch, off: 0 });
        for (let k = p + 1; k < end; k++) drop.add(k);
        begin = end;
        p = end - 1;
        break;
      }
      if (writes(i.op)) for (const [off, r] of regs) if (r === i.dst) regs.delete(off);
      if (i.op === 0x79 && i.src === src && i.dst !== src && q >= until && terms.includes(i.off)) regs.set(i.off, i.dst);
    }
  }
  if (!insert.size) return;
  const position: number[] = [];
  let count = 0;
  for (const [p, i] of code.slice().entries()) {
    position[p] = count;
    for (const extra of insert.get(p) ?? []) code[count++] = extra;
    if (!drop.has(p)) code[count++] = i;
  }
  position.push(count);
  code.length = count;
  for (const i of code) if (i.target !== undefined) i.target = position[i.target];
}

// A raw input starts in r1. Leaf arms can keep it there, while an arm
// that calls out needs the usual callee-saved copy. Require the selector
// and header to leave both registers intact all the way to each arm.
function delayCopy(code: Instruction[], start: number, arms: [number, number][], drop: Set<number>, pack: boolean) {
  const save = new Set<number>();
  const copy = code.findIndex((i) => i.op === MOV && i.dst === 6 && i.src === 1);
  if (copy < 0 || copy >= start || arms.at(-1)?.[1] !== code.length - 1) return;
  const swap = new Set<number>();
  const guards: [Instruction, Instruction, number][] = [];
  let pos = copy + 1;
  for (const [a, b] of arms) {
    for (; pos < a; pos++) {
      const i = code[pos];
      if (i.op === CALL || (writes(i.op) && (i.dst === 1 || i.dst === 6))) return;
      if ((readsSrc(i.op) && i.src === 1) || (readsDst(i.op) && i.dst === 1)) return;
      swap.add(pos);
    }
    pos = b + 1;
    const live: number[] = [];
    let calls = false;
    for (let p = b; p >= a; p--) {
      const i = code[p];
      if (i.op === CALL) calls = true;
      if (i.target !== undefined && (i.target < a || i.target > b)) return;
      let mask = i.op === JA ? 0 : (live[p + 1] ?? 0);
      if (i.target !== undefined) mask |= live[i.target];
      if (!drop.has(p)) {
        if (pack && i.op === CALL) mask |= 0x3f;
        if (writes(i.op)) mask &= ~(1 << i.dst);
        if (readsDst(i.op)) mask |= 1 << i.dst;
        if (readsSrc(i.op)) mask |= 1 << i.src;
      }
      live[p] = mask;
    }
    if (calls) {
      // Keep the input in r1 through straight-line validation. Unbound
      // failure edges exit the program. Stop before a branch can skip
      // the save, either register changes, or a call consumes r1.
      let at = a;
      while (pack && at < b) {
        const i = code[at];
        if (i.target !== undefined || i.op === CALL || i.op === JA) break;
        if (!drop.has(at)) {
          // A wide bound can temporarily occupy r1 even when the
          // comparison is its only use. Choose a dead scratch register
          // and defer rewriting until every arm has been checked.
          if (i.op === WIDE && i.dst === 1 && at + 2 <= b && !drop.has(at + 1)) {
            const guard = code[at + 1];
            const free = [2, 3, 4, 5, 7, 8, 9].find((r) => !(live[at] & (1 << r)));
            if (
              free !== undefined &&
              jump(guard.op) &&
              guard.target === undefined &&
              readsSrc(guard.op) &&
              guard.src === 1 &&
              guard.dst !== 1 &&
              guard.dst !== 6 &&
              !(live[at + 2] & 2)
            ) {
              guards.push([i, guard, free]);
              at += 2;
              continue;
            }
          }
          if (writes(i.op) && (i.dst === 1 || i.dst === 6)) break;
          if ((readsSrc(i.op) && i.src === 1) || (readsDst(i.op) && i.dst === 1)) break;
          swap.add(at);
        }
        at++;
      }
      save.add(at);
    } else {
      if (live[a] & 2) return;
      for (let p = a; p <= b; p++) swap.add(p);
    }
  }
  if (save.size === arms.length) return;
  for (const [literal, guard, reg] of guards) literal.dst = guard.src = reg;
  drop.add(copy);
  const rename = (r: number) => (r === 1 ? 6 : r === 6 ? 1 : r);
  for (const p of swap) {
    const i = code[p];
    if (writes(i.op) || readsDst(i.op)) i.dst = rename(i.dst);
    if (readsSrc(i.op)) i.src = rename(i.src);
  }
  return { save, copy: code[copy] };
}

// A branch may enter a dispatch arm after its selector comparisons.
// Only color a closed suffix with no external entry past its first slot.
export function optimizeOperations(code: Instruction[], start: number, input: number, pack = false) {
  if (code.some((i, p) => p >= start && ((i.op === CALL && i.src === 0 && i.imm !== (0xa226d3eb | 0)) || (i.target !== undefined && i.target <= p)))) return;
  const drop = new Set<number>();
  const arms: [number, number][] = [];
  let first = start;
  for (let p = start; p < code.length; p++) {
    if (code[p].op !== EXIT) continue;
    for (let j = first; j < p; j++) {
      const t = code[j].target;
      if (t !== undefined && t > p) first = j + 1;
    }
    for (let j = 0; j < first; j++) {
      const t = code[j].target;
      if (t !== undefined && t > first && t <= p) first = t;
    }
    const begin = first;
    first = p + 1;
    arms.push([begin, p]);
    if (p - begin < 3 || p - begin > 512 || code.slice(begin, p).some((i) => i.target !== undefined && i.target > p)) continue;
    let best;
    for (const window of [96, 32, 16, 8, 4, 0]) {
      const result = plan(code, begin, p + 1, input, window);
      if (result && (!best || result.saved > best.saved)) best = result;
    }
    if (best && best.saved > 0)
      for (const [k, c] of best.changes) {
        if (c) Object.assign(code[k], c);
        else drop.add(k);
      }
  }
  const delayed = input ? delayCopy(code, start, arms, drop, pack) : undefined;
  const position: number[] = [];
  let count = 0;
  for (const [p, i] of code.slice().entries()) {
    position[p] = count;
    if (delayed?.save.has(p)) code[count++] = { ...delayed.copy };
    if (!drop.has(p)) code[count++] = i;
  }
  position.push(count);
  code.length = count;
  for (const i of code) if (i.target !== undefined) i.target = position[i.target];
  return position[start];
}

// Treat a store or a call as a hard boundary for account and stack
// loads. Split at branch targets and pin every value used by a successor.
export function optimizeSettlement(code: Instruction[], start: number) {
  if (!code.some((i) => i.op === CALL && i.src === 0 && i.imm === (0xa22b9c85 | 0))) return;
  const labels = new Set<number>();
  for (const [p, i] of code.entries()) {
    if (i.target !== undefined) {
      labels.add(i.target);
      if (i.target <= p) start = Math.max(start, p + 1);
    }
  }
  const { live } = liveRegisters(code, start);
  const drop = new Set<number>();
  function optimize(begin: number, end: number) {
    if (end - begin < 3) return;
    let best;
    for (const window of [128, 64, 32, 20, 16, 8, 4]) {
      const result = plan(code, begin, end, 0, window, live[end]);
      if (result && (!best || result.saved > best.saved)) best = result;
    }
    if (best && best.saved > 0)
      for (const [p, change] of best.changes) {
        if (change) Object.assign(code[p], change);
        else drop.add(p);
      }
  }
  let begin = start;
  for (let p = start; p < code.length; p++) {
    const i = code[p];
    if (labels.has(p) || p - begin >= 256) {
      optimize(begin, p);
      begin = p;
    }
    if (i.op === CALL || i.op === EXIT || i.op === JA || i.target !== undefined || store(i.op)) {
      optimize(begin, p);
      begin = p + 1;
    }
  }
  // A checked addition can be followed by a user guard with the
  // same predicate. Its second failure edge is unreachable. Never
  // remove a guard that is itself a branch target.
  let prior: Instruction | undefined;
  for (let p = start; p < code.length; p++) {
    if (labels.has(p)) prior = undefined;
    if (drop.has(p)) continue;
    const i = code[p];
    if (
      prior &&
      i.target === undefined &&
      prior.target === undefined &&
      i.op === prior.op &&
      i.dst === prior.dst &&
      i.src === prior.src &&
      i.imm === prior.imm &&
      jump(i.op) &&
      i.op !== JA
    )
      drop.add(p);
    else prior = i;
  }
  const positions: number[] = [];
  let count = 0;
  for (const [p, i] of code.entries()) {
    positions.push(count);
    if (!drop.has(p)) code[count++] = i;
  }
  positions.push(count);
  code.length = count;
  for (const i of code) if (i.target !== undefined) i.target = positions[i.target];
}
