/** Linked SBPF v3. Targets are instruction indices here and slot deltas on disk. */
export interface Instruction {
  op: number;
  dst: number;
  src: number;
  off: number;
  imm: number;
  high?: number;
  target?: number;
}

export const CALL = 0x85,
  EXIT = 0x95,
  JA = 0x05,
  WIDE = 0x18,
  MOV = 0xbf,
  IMM = 0xb7;
export const load = (op: number) => (op & 0xe7) === 0x61;
export const store = (op: number) => (op & 0xe6) === 0x62;
export const alu = (op: number) => (op & 7) === 4 || (op & 7) === 7;
export const jump = (op: number) => ((op & 7) === 5 || (op & 7) === 6) && op !== CALL && op !== EXIT;
export const writes = (op: number) => alu(op) || load(op) || op === WIDE;
export const readsDst = (op: number) => store(op) || (jump(op) && op !== JA) || (alu(op) && (op & 0xf0) !== 0xb0);
export const readsSrc = (op: number) => load(op) || (store(op) && !!(op & 1)) || ((alu(op) || jump(op)) && !!(op & 8) && op !== 0xdc);

function supported(i: Instruction): boolean {
  const { op, dst, src } = i;
  if (dst > 10 || src > 10 || (writes(op) && dst === 10)) return false;
  if (op === CALL) return src === 0 || src === 1;
  if (op === EXIT || op === JA || load(op) || store(op)) return true;
  if (op === WIDE) return src === 0;
  if (jump(op)) return [1, 2, 3, 4, 5, 6, 7, 10, 11, 12, 13].includes(op >> 4);
  if (!alu(op)) return false;
  if (op >> 4 === 13) return op === 0xd4 || op === 0xdc;
  return op >> 4 <= 12 && (op >> 4 !== 8 || !(op & 8));
}

export function decode(text: Buffer): Instruction[] | undefined {
  if (!text.length || text.length % 8) return;
  const code: Instruction[] = [];
  const slots = new Map<number, number>();
  for (let p = 0; p < text.length; p += 8) {
    const i: Instruction = { op: text[p], dst: text[p + 1] & 15, src: text[p + 1] >> 4, off: text.readInt16LE(p + 2), imm: text.readInt32LE(p + 4) };
    if (!supported(i)) return;
    slots.set(p / 8, code.length);
    if (jump(i.op) || (i.op === CALL && i.src === 1)) i.target = p / 8 + 1 + (i.op === CALL ? i.imm : i.off);
    if (i.op === WIDE) {
      p += 8;
      if (p + 8 > text.length || text.readUInt32LE(p) !== 0) return;
      i.high = text.readInt32LE(p + 4);
    }
    code.push(i);
  }
  for (const i of code) {
    if (i.target === undefined) continue;
    const target = slots.get(i.target);
    if (target === undefined) return;
    i.target = target;
  }
  if (![JA, EXIT].includes(code.at(-1)!.op)) return;
  return code;
}

/** Rebuild the instruction addresses after allocation and fusion. Never
 * truncate a branch that no longer fits its signed displacement. */
export function encode(code: Instruction[]): Buffer | undefined {
  let count = 0;
  const positions = code.map((i) => {
    const at = count;
    count += i.op === WIDE ? 2 : 1;
    return at;
  });
  const text = Buffer.alloc(count * 8);
  for (const [index, i] of code.entries()) {
    const p = 8 * positions[index];
    let { off, imm } = i;
    if (i.target !== undefined) {
      const target = positions[i.target];
      if (target === undefined) return;
      const delta = target - positions[index] - 1;
      if (i.op === CALL) imm = delta;
      else off = delta;
    }
    if (off < -32768 || off > 32767) return;
    text[p] = i.op;
    text[p + 1] = i.src * 16 + i.dst;
    text.writeInt16LE(off, p + 2);
    text.writeInt32LE(imm, p + 4);
    if (i.op === WIDE) text.writeInt32LE(i.high!, p + 12);
  }
  return text;
}
