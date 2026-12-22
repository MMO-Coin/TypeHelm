import { type Mut, type u64 } from "typehelm";

/** @discriminator 0x2a00000000000000 */
export interface ResultCell {
  status: u64;
  p: u64;
  q: u64;
  r: u64;
  s: u64;
  t: u64;
}

/** @discriminator 0x01 */
export function coverage(cell: Mut<ResultCell>, a: u64, b: u64, c: u64, d: u64, e: u64, f: u64, g: u64, h: u64): void {
  const p = a - b - c - d;
  const q = e - f - g - h;
  cell.status = 1n;
  cell.p = p;
  cell.q = q;
  cell.r = 0n;
  cell.s = 0n;
  cell.t = 0n;
}
