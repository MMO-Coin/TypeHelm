import type { Assembler } from "./assembler.js";
import { CALL, EXIT, IMM, JA, MOV, type Instruction } from "./isa.js";

// Internal v3 calling convention: r1, r2, r3 are the two factors and
// divisor. Return the quotient in r0 and an error code in r1. The VM
// preserves r6..r9. All scratch values here live in registers.
export function ratios(a: Assembler) {
  const { ins, literal, code, bind, fail } = a;
  const wide: Instruction[] = [];
  const decimals = new Map<number, Instruction[]>();
  function emit(scale: bigint | undefined, ceil: boolean) {
    let unit = 10n;
    if (scale && !ceil) while (unit * unit < scale) unit *= 10n;
    if (!ceil && scale === unit * unit && 2n * scale + unit <= 0xffffffffffffffffn && unit <= 0x7fffffffn) {
      let group = decimals.get(Number(unit));
      if (!group) decimals.set(Number(unit), (group = []));
      group.push(ins(CALL, 0, 1));
    } else {
      ins(IMM, 4, 0, ceil ? 1 : 0);
      wide.push(ins(CALL, 0, 1));
    }
    if (scale === undefined || scale === 0n) fail(ins(0x15, 1, 0, 5101), 5101, "division by zero");
    fail(ins(0x55, 1), 5100, "arithmetic overflow");
  }
  function ok() {
    ins(IMM, 1);
    ins(EXIT);
  }
  function decimal(unit: number) {
    // Split both factors at sqrt(scale). The low product contributes a
    // carry to the middle sum before the final division.
    const large = [ins(0x2d, 1, 3), ins(0x2d, 2, 3)];
    const identity = ins(0x1d, 1, 3);
    ins(MOV, 4, 1);
    ins(0x97, 4, 0, unit);
    ins(0x37, 1, 0, unit);
    ins(MOV, 5, 2);
    ins(0x97, 5, 0, unit);
    ins(0x37, 2, 0, unit);
    ins(MOV, 0, 1);
    ins(0x2f, 0, 2);
    ins(0x2f, 1, 5);
    ins(0x2f, 2, 4);
    ins(0x0f, 1, 2);
    ins(0x2f, 4, 5);
    ins(0x37, 4, 0, unit);
    ins(0x0f, 1, 4);
    ins(0x37, 1, 0, unit);
    ins(0x0f, 0, 1);
    ok();
    bind(identity);
    ins(MOV, 0, 2);
    ok();
    bind(...large);
    ins(IMM, 4);
    wide.push(ins(JA));
  }

  // Divide the upper word r5 followed by one 32-bit digit by the
  // normalized divisor (high r9, low r6). As in ts_div_digit, the
  // estimate can be at most two too large. Stop on a remainder carry.
  function digit(input: number) {
    ins(MOV, 1, 5);
    ins(0x3f, 1, 9);
    ins(MOV, 2, 5);
    ins(0x9f, 2, 9);
    ins(0x67, 2, 0, 32);
    ins(0x4f, 2, input);
    const retry = code.length;
    const oversized = ins(0x2d, 1, 8);
    ins(MOV, 7, 1);
    ins(0x2f, 7, 6);
    const exact = ins(0xbd, 7, 2);
    bind(oversized);
    ins(0x07, 1, 0, -1);
    ins(MOV, 7, 9);
    ins(0x67, 7, 0, 32);
    ins(0x0f, 2, 7);
    ins(0x3d, 2, 7).target = retry;
    bind(exact);
  }
  function finish() {
    for (const [unit, sites] of decimals) {
      bind(...sites);
      decimal(unit);
    }
    if (!wide.length) return;
    bind(...wide);
    const zero = ins(0x15, 3);
    // Form hi:lo in r5:r0 from four 32-bit partial products. The two
    // cross products include the carry from the preceding digit.
    ins(MOV, 0, 1);
    ins(0x2f, 0, 2);
    literal(8, 0xffffffffn);
    ins(MOV, 6, 1);
    ins(0x5f, 6, 8);
    ins(0x77, 1, 0, 32);
    ins(MOV, 7, 2);
    ins(0x5f, 7, 8);
    ins(0x77, 2, 0, 32);
    ins(MOV, 5, 1);
    ins(0x2f, 5, 2);
    ins(0x2f, 1, 7);
    ins(0x2f, 2, 6);
    ins(0x2f, 6, 7);
    ins(0x77, 6, 0, 32);
    ins(0x0f, 1, 6);
    ins(MOV, 6, 1);
    ins(0x5f, 6, 8);
    ins(0x0f, 2, 6);
    ins(0x77, 1, 0, 32);
    ins(0x77, 2, 0, 32);
    ins(0x0f, 5, 1);
    ins(0x0f, 5, 2);
    const floor = ins(0x15, 4);
    ins(MOV, 4, 3);
    ins(0x07, 4, 0, -1);
    ins(0x0f, 0, 4);
    const noCarry = ins(0x3d, 0, 4);
    ins(0x07, 5, 0, 1);
    bind(floor, noCarry);
    const overflow = ins(0x3d, 5, 3);
    const pair = ins(0x55, 5);
    ins(0x3f, 0, 3);
    ok();
    bind(pair);
    const large = ins(0x2d, 3, 8);
    // A single-digit divisor needs just two ordinary divisions.
    ins(MOV, 1, 0);
    ins(0x77, 1, 0, 32);
    ins(0x67, 5, 0, 32);
    ins(0x4f, 5, 1);
    ins(MOV, 1, 5);
    ins(0x3f, 1, 3);
    ins(0x67, 1, 0, 32);
    ins(0x9f, 5, 3);
    ins(0x67, 5, 0, 32);
    ins(0x5f, 0, 8);
    ins(0x4f, 0, 5);
    ins(0x3f, 0, 3);
    ins(0x4f, 0, 1);
    ok();
    bind(large);
    // Scale all three words by floor(MAX / divisor), at most 2^32-1.
    // The divisor's top bit is now set and the numerator still fits.
    ins(IMM, 1, 0, -1);
    ins(0x3f, 1, 3);
    const normalized = ins(0x15, 1, 0, 1);
    ins(MOV, 2, 0);
    ins(0x5f, 2, 8);
    ins(0x2f, 2, 1);
    ins(0x77, 2, 0, 32);
    ins(MOV, 4, 0);
    ins(0x77, 4, 0, 32);
    ins(0x2f, 4, 1);
    ins(0x0f, 4, 2);
    ins(0x77, 4, 0, 32);
    ins(0x2f, 5, 1);
    ins(0x0f, 5, 4);
    ins(0x2f, 0, 1);
    ins(0x2f, 3, 1);
    bind(normalized);
    ins(MOV, 9, 3);
    ins(0x77, 9, 0, 32);
    ins(MOV, 6, 3);
    ins(0x5f, 6, 8);
    ins(MOV, 4, 0);
    ins(0x77, 4, 0, 32);
    const small = ins(0xad, 5, 9);
    digit(4);
    ins(0x67, 5, 0, 32);
    ins(0x4f, 5, 4);
    ins(MOV, 4, 1);
    ins(0x67, 4, 0, 32);
    ins(0x2f, 1, 3);
    ins(0x1f, 5, 1);
    const second = ins(JA);
    bind(small);
    ins(0x67, 5, 0, 32);
    ins(0x4f, 5, 4);
    ins(IMM, 4);
    bind(second);
    ins(0x5f, 0, 8);
    digit(0);
    ins(MOV, 0, 4);
    ins(0x4f, 0, 1);
    ok();
    bind(zero);
    ins(IMM, 1, 0, 5101);
    ins(EXIT);
    bind(overflow);
    ins(IMM, 1, 0, 5100);
    ins(EXIT);
  }
  return { emit, finish };
}
