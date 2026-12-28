import { diagnosticAt, type Diagnostic } from "../compiler/diagnostics.js";
import { isWritable, type ProgramModel, type AccountParam } from "../compiler/model.js";

type Review = Diagnostic & { rule: string; instruction: string; account?: string };

/** Review the declarations after alias expansion and account group resolution. Body checks may satisfy a policy manually. */
export function auditProgram(model: ProgramModel) {
  const reviews: Review[] = [];
  const instructions = model.instructions.map((ix) => {
    const writable = ix.accounts.filter((a) => isWritable(a.kind)).map((a) => a.name);
    const signers = ix.accounts.filter((a) => !a.optional && (a.kind.kind === "signer" || a.constraints.signed)).map((a) => a.name);
    function review(rule: string, message: string, hint: string, account?: AccountParam) {
      reviews.push({ rule, instruction: ix.name, ...(account ? { account: account.name } : {}), ...diagnosticAt(account?.node ?? ix.node, message, hint) });
    }
    if (writable.length && !signers.length)
      review(
        "THS001",
        "Writable accounts without a required signer.",
        "Confirm permissionless writes are intended or require a Signer tied to the state authority.",
      );
    for (const a of ix.accounts) {
      const c = a.constraints;
      if (a.kind.kind === "info" && a.kind.mut && !a.kind.systemOwned && !c.owner && !c.address)
        review(
          "THS002",
          "Writable AccountInfo has no declared owner or fixed address.",
          "Check the account identity and owner before using its data. Prefer a typed account where possible.",
          a,
        );
      if (a.kind.kind === "program" && !a.kind.address && !c.address)
        review("THS003", "Program address is selected by the caller.", "Pin the program with Program or check it against an allowlist before CPI.", a);
      if (c.dup && isWritable(a.kind))
        review("THS004", "Writable account permits duplicates.", "Check that the operation is valid when writable roles share one account.", a);
    }
    if (ix.fallback) review("THS005", "Fallback handles unmatched instruction data.", "Review input lengths and permissions on the fallback path.");
    if (model.constants.get("SBPF_V3_RAW")?.value === true)
      review("THS006", "Raw SBPF v3 ABI selected.", "Verify the fixed account layout and argument encoding against the raw ABI.");
    return { name: ix.name, signers, writable };
  });
  return { program: model.name, instructions, reviews };
}
