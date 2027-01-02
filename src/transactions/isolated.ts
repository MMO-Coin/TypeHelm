import type { Instruction } from "@solana/kit";
import { BUDGET } from "../batch-layout.js";
import { TransactionCompatibilityError } from "./errors.js";

export function assertIsolated(instructions: readonly Instruction[]) {
  if (instructions.length !== 1 || instructions[0].programAddress === BUDGET)
    throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Isolation requires exactly one application instruction", { field: "instructions" });
}

// Upper bound for implicit v0 allocation. Builtins can receive less. Both
// simulations run with the bank's actual allocation and no injected limit.
export function implicitUnits(instructions: readonly Instruction[], maximum: number) {
  return Math.min(maximum, instructions.length * 200_000);
}
