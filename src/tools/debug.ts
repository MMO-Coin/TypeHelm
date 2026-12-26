import { decodeAddress } from "../keys.js";
import { printable, TYPESOL_ERRORS } from "./clientgen.js";

type ErrorInfo = { name: string; msg?: string };
interface Frame {
  program: string;
  depth?: number;
  marker?: string;
  consumed?: number;
  budget?: number;
}
interface Failure extends Frame {
  line: number;
  reason: string;
  code?: number;
  name?: string;
  message?: string;
  suggestion?: string;
}

const guidance: Record<string, string> = {
  ConstraintSeeds: "Compare the PDA seeds, their order, bump and program ID with the client.",
  ConstraintMut: "Check that the client passes the expected writable account.",
  ConstraintSigner: "Check the signer and the signatures attached by the client.",
  AccountNotSigner: "Check the required signer and the signatures on the transaction.",
  AccountOwnedByWrongProgram: "Check the account owner and the program ID for this cluster.",
  AccountDiscriminatorMismatch: "Check the account order and the data layout against the deployed IDL.",
  AccountNotEnoughKeys: "Compare the supplied account list with the instruction in the IDL.",
  InstructionDidNotDeserialize: "Compare the instruction arguments with the deployed IDL.",
  ArithmeticOverflow: "Check the input ranges, units and intermediate arithmetic.",
  DivisionByZero: "Check the denominator before dividing.",
  IndexOutOfBounds: "Check the index against the current collection length.",
  HeapExhausted: "Check allocations and the maximum collection sizes.",
};

function errorTable(raw: unknown) {
  if (raw === undefined) return;
  if (!raw || typeof raw !== "object") throw new Error("Expected an IDL object.");
  const idl = raw as { address?: string; metadata?: { description?: string }; errors?: { code: number; name: string; msg?: string }[] };
  if (typeof idl.address !== "string" || !decodeAddress(idl.address)) throw new Error("The IDL needs a valid program address to match its errors to logs.");
  if (idl.errors !== undefined && !Array.isArray(idl.errors)) throw new Error("The IDL errors field must be a list.");
  const custom = new Map<number, ErrorInfo>();
  for (const e of idl.errors ?? []) {
    if (
      !e ||
      !Number.isInteger(e.code) ||
      e.code < 0 ||
      e.code > 0xffffffff ||
      typeof e.name !== "string" ||
      !e.name ||
      (e.msg !== undefined && typeof e.msg !== "string") ||
      custom.has(e.code)
    )
      throw new Error("Expected unique unsigned 32-bit IDL error codes with names and optional messages.");
    custom.set(e.code, { name: e.name, msg: e.msg });
  }
  return { address: idl.address, custom, branded: ["Built with TypeHelm", "Built with TypeSOL"].includes(idl.metadata?.description ?? "") };
}

/** Decode each runtime failure in its own invocation. A failed CPI can be handled by its caller. */
export function debugLogs(text: string, idl?: unknown, program?: string) {
  const table = errorTable(idl);
  const stack: Frame[] = [];
  const failures: Failure[] = [];
  let invocations = 0;
  const lines = text.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    const invoke = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
    if (invoke) {
      const depth = Number(invoke[2]);
      while (stack.length && stack.at(-1)!.depth! >= depth) stack.pop();
      stack.push({ program: invoke[1], depth });
      if (!program || invoke[1] === program) invocations++;
      continue;
    }
    const top = stack.at(-1);
    const marker = /^Program log: ts:(.+:\d+)$/.exec(line);
    if (top && marker) {
      top.marker = marker[1];
      continue;
    }
    const units = /^Program (\w+) consumed (\d+) of (\d+) compute units$/.exec(line);
    if (top && units && units[1] === top.program) {
      top.consumed = Number(units[2]);
      top.budget = Number(units[3]);
      continue;
    }
    const finish = /^Program (\w+) (?:success|failed: (.+))$/.exec(line);
    if (!finish) continue;
    const id = finish[1],
      reason = finish[2];
    const frame = top?.program === id ? stack.pop() : undefined;
    if (!frame) stack.length = 0;
    if (!reason || (program && id !== program)) continue;
    const f: Failure = { ...frame, program: id, reason, line: i + 1 };
    const code = /^custom program error: (0x[\da-f]+|\d+)$/i.exec(reason)?.[1];
    if (code && Number(code) <= 0xffffffff) {
      f.code = Number(code);
      if (table?.address === id) {
        const custom = table.custom.get(f.code);
        if (custom) {
          f.name = custom.name;
          f.message = custom.msg;
        } else if (table.branded) {
          f.name = TYPESOL_ERRORS[f.code];
          if (f.name) f.suggestion = guidance[f.name];
        }
      }
      if (!f.name) f.suggestion = "Check error " + f.code + " in the deployed IDL for " + id + ".";
    } else if (/computational budget exceeded|compute units exceeded|exceeded.*(?:CU|compute units)/i.test(reason)) {
      f.suggestion = "Use a profiled build and typehelm profile to find the most expensive statements.";
    }
    failures.push(f);
  }
  return { invocations, failures };
}

export function formatFailures(result: ReturnType<typeof debugLogs>) {
  if (!result.failures.length)
    return result.invocations ? "No failed invocations found in these logs." : "No matching invocations found. Supply Solana runtime logs, one entry per line.";
  return result.failures
    .map((f) => {
      const heading = "Log line " + f.line + " | " + f.program + (f.depth !== undefined ? " | depth " + f.depth : "");
      const out = [heading, "  " + printable(f.reason) + (f.code !== undefined ? " (" + f.code + ")" : "")];
      if (f.name) out.push("  " + printable(f.name) + (f.message ? " | " + printable(f.message) : ""));
      if (f.marker) out.push("  Last profile marker: " + printable(f.marker));
      if (f.consumed !== undefined) out.push("  Compute units: " + f.consumed + " of " + f.budget);
      if (f.suggestion) out.push("  hint: " + f.suggestion);
      return out.join("\n");
    })
    .join("\n\n");
}
