import {
  type Address,
  type Instruction,
  AccountRole,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  isSignerRole,
  mergeRoles,
  pipe,
  setTransactionMessageFeePayer,
  getTransactionMessageSize,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
} from "@solana/kit";
export const BUDGET = "ComputeBudget111111111111111111111111111111";
export const MAX_UNITS = 1_400_000;
// These programs can use absolute instruction indices. Moving their instructions can change what they verify.
const indexedPrograms = new Set([
  "Ed25519SigVerify111111111111111111111111111",
  "KeccakSecp256k11111111111111111111111111111",
  "Secp256r1SigVerify1111111111111111111111111",
]);

export class BatchPrivilegeError extends Error {}

export function batchLayout(payer: Address, groups: readonly (readonly Instruction[])[]) {
  const instructions: Instruction[] = [];
  const groupOffsets: number[] = [];
  const combined = new Map<Address, AccountRole>();
  let separateSignatureCount = 0;
  for (const group of groups) {
    if (!group.length) throw new Error("Empty batch group");
    groupOffsets.push(instructions.length);
    const roles = new Map<Address, AccountRole>([[payer, AccountRole.WRITABLE_SIGNER]]);
    for (const ix of group) {
      if (ix.programAddress === BUDGET) throw new Error("Set one batch budget in options instead of per-group budget instructions");
      if (indexedPrograms.has(ix.programAddress) || ix.accounts?.some((a) => a.address === "Sysvar1nstructions1111111111111111111111111"))
        throw new Error("Cannot batch instructions that may depend on transaction indices");
      const data = ix.data;
      if (ix.programAddress === "11111111111111111111111111111111" && data?.[0] === 4 && data[1] === 0 && data[2] === 0 && data[3] === 0)
        throw new Error("Durable nonce instructions cannot be batched with a recent blockhash");
      if (!roles.has(ix.programAddress)) roles.set(ix.programAddress, AccountRole.READONLY);
      for (const meta of ix.accounts ?? []) {
        const old = roles.get(meta.address) ?? AccountRole.READONLY;
        roles.set(meta.address, mergeRoles(old, meta.role));
      }
      instructions.push(ix);
    }
    // Solana merges signer and writable flags across the whole message, including unrelated calls.
    for (const [key, role] of roles) {
      if (combined.has(key) && combined.get(key) !== role) throw new BatchPrivilegeError("Batch would change signer or writable privileges for " + key);
      combined.set(key, role);
      if (isSignerRole(role)) separateSignatureCount++;
    }
  }
  const signatureCount = [...combined.values()].filter(isSignerRole).length;
  return { instructions, groupOffsets, separateSignatureCount, signatureCount, accountCount: combined.size };
}

export function copyInstructions(instructions: readonly Instruction[]): Instruction[] {
  return instructions.map((ix) => ({
    ...ix,
    ...(ix.data && { data: Uint8Array.from(ix.data) }),
    ...(ix.accounts && { accounts: ix.accounts.map((account) => ({ ...account })) }),
  }));
}

export function messageFor(payer: Address, instructions: readonly Instruction[]) {
  return pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
}

export function batchBytes(payer: Address, instructions: readonly Instruction[], priceSlot: boolean) {
  const limited = setTransactionMessageComputeUnitLimit(MAX_UNITS, messageFor(payer, instructions));
  return getTransactionMessageSize(priceSlot ? setTransactionMessageComputeUnitPrice(0n, limited) : limited);
}
