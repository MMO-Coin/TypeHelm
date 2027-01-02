import { createHash } from "node:crypto";
import type { Address, Instruction } from "@solana/kit";
import type { BusinessOperation } from "@typehelm/cli/execution";

export function digest(value: unknown) {
  return createHash("sha256")
    .update(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? { integer: v.toString() } : v)))
    .digest("hex");
}
export function applicationInstructions(instructions: readonly Instruction[]) {
  return instructions.map((ix) => ({
    program: ix.programAddress,
    accounts: (ix.accounts ?? []).map(({ address, role }) => ({ address, role })),
    data: Buffer.from(ix.data ?? []).toString("hex"),
  }));
}
// Only the SDK lane may supply the v0 compute limit. Keep every application meta in order.
export function shadowInstructions(wire: readonly Instruction[], expected: readonly Instruction[], candidate: boolean) {
  const app: Instruction[] = [];
  let computeUnits: number | undefined;
  for (const ix of wire) {
    if (ix.programAddress !== "ComputeBudget111111111111111111111111111111") {
      app.push(ix);
      continue;
    }
    if (!candidate || computeUnits !== undefined || ix.accounts?.length || ix.data?.length !== 5 || ix.data[0] !== 2)
      throw Error("Unexpected shadow budget instruction");
    computeUnits = Buffer.from(ix.data).readUInt32LE(1);
    if (!computeUnits || computeUnits > 1_400_000) throw Error("Invalid shadow compute limit");
  }
  const instructions = applicationInstructions(app);
  if (!instructions.length || digest(instructions) !== digest(applicationInstructions(expected))) throw Error("Changed shadow application instructions");
  return { instructions, computeUnits };
}
export interface ShadowRow {
  action: string;
  operation: BusinessOperation;
  amount: bigint;
  payer: Address;
  signers: readonly Address[];
  instructions: ReturnType<typeof applicationInstructions>;
  before: string;
  after: string;
  effects: { lamports: bigint; tokens: bigint; refund: bigint; sponsorReturn: bigint; outstanding: bigint; fee: bigint };
  outcome: "completed" | "rejected";
  error: number | null;
  signature?: string;
  blockhash?: string;
}

// Compare each binding once in order. Never put a raw packet, address, balance or key in diagnostics.
export function compareShadow(reference: readonly ShadowRow[], candidate: readonly ShadowRow[], lane: "A/B" | "B/C") {
  if (!reference.length || reference.length !== candidate.length) throw Error(lane + " operation count");
  const seen = new Set<string>();
  const rows = reference.map((row, i) => {
    const key = digest([
      // A rejected read-only preview and its later payout share one business ID.
      row.action === "preview-rebate" && row.outcome === "rejected" && row.before === row.after ? "preview" : "execution",
      row.operation.genesisHash,
      row.operation.programAddress,
      row.operation.scope,
      row.operation.subject,
      row.operation.action,
      row.operation.nonce,
    ]);
    if (seen.has(key)) throw Error(lane + " duplicate operation");
    seen.add(key);
    const normalized = ({ signature: _signature, blockhash: _blockhash, ...fields }: ShadowRow) => fields;
    const left = normalized(row),
      right = normalized(candidate[i]);
    for (const field of Object.keys(left) as (keyof typeof left)[]) {
      if (digest(left[field]) !== digest(right[field])) throw Error(lane + " mismatch at " + i + " in " + field);
    }
    if (digest(left) !== digest(right)) throw Error(lane + " unexpected fields at " + i);
    return left;
  });
  return {
    count: rows.length,
    completed: rows.filter((row) => row.outcome === "completed").length,
    rejected: rows.filter((row) => row.outcome === "rejected").length,
    sha256: digest(rows),
  };
}
