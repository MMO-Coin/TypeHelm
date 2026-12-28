import { address, type Address, type Instruction, type KeyPairSigner } from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import { flattenAccounts, programHarness, loadClonedAccounts, type TestIdl, type TestProgram, type AccountInput } from "../testing.js";
import { debugLogs } from "./debug.js";

export type Artifact = { idl: TestIdl; bytes: Buffer; hash: string };
export type Scenario = (
  t: TestProgram,
  user: Address,
) => Promise<{
  actions: Record<string, { label: string; fields: Record<string, number>; instruction: (values: bigint[]) => Promise<Instruction> }>;
  snapshot: () => unknown;
}>;

export function studioInput(type: unknown, raw: string): unknown {
  if (typeof raw !== "string") throw Error("Enter a value for each argument.");
  if (typeof type === "object" && type && "option" in type) return raw === "" ? null : studioInput(type.option, raw);
  if (type === "bool") {
    if (raw !== "true" && raw !== "false") throw Error("Choose true or false.");
    return raw === "true";
  }
  if (type === "pubkey") return address(raw);
  if (type === "string") return raw;
  if (typeof type === "string" && /^[ui](8|16|32|64|128)$/.test(type)) {
    if (!/^-?\d{1,39}$/.test(raw)) throw Error("Enter a whole number for " + type + ".");
    const value = BigInt(raw);
    if ((type[0] === "u" ? BigInt.asUintN : BigInt.asIntN)(Number(type.slice(1)), value) !== value) throw Error("Outside the " + type + " range.");
    return value;
  }
  return JSON.parse(raw, (_, v) => {
    if (typeof v === "number" && !Number.isSafeInteger(v)) throw Error("Quote large integers in JSON.");
    return v;
  });
}

function forms(idl: TestIdl) {
  return idl.instructions.map((ix) => ({ name: ix.name, args: ix.args, accounts: flattenAccounts(ix.accounts as Parameters<typeof flattenAccounts>[0]) }));
}

interface Ledger {
  compatible(next: Artifact): boolean;
  reload(next: Artifact): void;
  view(): {
    program: Address;
    wallets: Address[];
    instructions: ReturnType<typeof forms>;
    known: Record<string, Address>;
    slot: bigint;
    actions: unknown[];
    metrics: unknown;
  };
  advance(): void;
  execute(
    name: string,
    values: string[],
    keys: string[],
    preset: boolean,
  ): Promise<{
    name: string;
    values: string[];
    ok: boolean;
    units: number;
    logs: string[];
    error?: string;
    failures: ReturnType<typeof debugLogs>["failures"];
    accounts: { key: Address; before: unknown; after: unknown }[];
  }>;
}

export async function newLedger(artifact: Artifact, clones: string, scenario?: Scenario): Promise<Ledger> {
  const svm = new LiteSVM();
  const program = address(artifact.idl.address);
  svm.addProgram(program, artifact.bytes);
  loadClonedAccounts(svm as never, clones);
  let t = programHarness(svm, program, artifact.idl);
  const payer = await t.wallet(),
    guest = await t.wallet();
  const wallets = [payer, guest];
  const app = await scenario?.(t, payer.address);
  const remembered = new Map<string, Address>();
  const instructions = forms(artifact.idl);
  const layout = (idl: TestIdl) => JSON.stringify([idl.address, idl.accounts, idl.types, idl.instructions], (key, v) => (key === "docs" ? undefined : v));
  const schema = layout(artifact.idl);
  const snapshot = async (key: Address) => {
    const a = svm.getAccount(key);
    if (!a.exists) return null;
    let value: unknown;
    const kind = a.programAddress === program && t.idl.accounts?.find((x) => x.discriminator.every((n, i) => a.data[i] === n));
    if (kind) {
      try {
        value = await t.account(kind.name, key);
      } catch {
        value = "Could not decode account";
      }
    } else if (
      (a.programAddress === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" && a.data.length === 165) ||
      (a.programAddress === "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" && (a.data.length === 165 || a.data[165] === 2))
    )
      value = { tokens: t.tokenBalance(key) };
    return { owner: a.programAddress, lamports: a.lamports, bytes: a.data.length, value };
  };
  function signer(key: string): KeyPairSigner {
    const wallet = wallets.find((w) => w.address === key);
    if (!wallet) throw Error("Choose a local signer.");
    return wallet;
  }
  return {
    compatible: (next: Artifact) => layout(next.idl) === schema,
    reload(next: Artifact) {
      if (layout(next.idl) !== schema) throw Error("The interface changed. Reset the ledger.");
      const updated = programHarness(svm, program, next.idl);
      svm.addProgram(program, next.bytes);
      t = updated;
    },
    view() {
      let metrics;
      try {
        metrics = app?.snapshot();
      } catch {
        // Raw instructions may close an account expected by a starter's dashboard.
        metrics = { Scenario: "Reset the ledger to restore the demo accounts." };
      }
      return {
        program,
        wallets: wallets.map((w) => w.address),
        instructions,
        known: Object.fromEntries(remembered),
        slot: svm.getClock().slot,
        actions: Object.entries(app?.actions ?? {}).map(([name, a]) => ({ name, label: a.label, fields: a.fields })),
        metrics,
      };
    },
    advance() {
      t.warp({ slot: svm.getClock().slot + 5n });
    },
    async execute(name: string, values: string[], keys: string[], preset: boolean) {
      const form = instructions.find((ix) => ix.name === name);
      let ix: Instruction;
      if (preset) {
        if (!app || !Object.hasOwn(app.actions, name)) throw Error("Unknown action.");
        const a = app.actions[name];
        if (values.length !== Object.keys(a.fields).length) throw Error("Check the number of inputs.");
        ix = await a.instruction(values.map((v) => studioInput("u64", v) as bigint));
      } else {
        if (!form || values.length !== form.args.length || keys.length !== form.accounts.length) throw Error("Check instruction arguments and accounts.");
        const args = Object.fromEntries(form.args.map((a, i) => [a.name, studioInput(a.type, values[i])]));
        const inputs: Record<string, AccountInput> = Object.create(null);
        for (const [i, a] of form.accounts.entries()) {
          const key = keys[i];
          if (a.address) {
            if (key && key !== a.address) throw Error("Fixed account: " + a.name);
          } else if (a.signer && (key || !a.optional)) inputs[a.name] = signer(key);
          else if (key) inputs[a.name] = address(key);
        }
        ix = t.ix(name, args, inputs);
      }
      if (ix.programAddress !== program) throw Error("Wrong program. Rebuild the app.");
      const metas = ix.accounts ?? [];
      const accounts = [...new Set([payer.address, ...metas.map((m) => m.address)])];
      const before = await Promise.all(accounts.map(snapshot));
      const res = await t.send(payer, ix);
      const failed = res instanceof FailedTransactionMetadata;
      const meta = failed ? res.meta() : res;
      if (!failed && form && !preset)
        form.accounts.forEach((a, i) => {
          if (!a.signer && !a.address && metas[i] && metas[i].address !== program) remembered.set(a.name, metas[i].address);
        });
      const logs = meta.logs();
      const after = await Promise.all(accounts.map(snapshot));
      return {
        name,
        values,
        ok: !failed,
        units: Number(meta.computeUnitsConsumed()),
        logs,
        error: failed ? String(res.err()) : undefined,
        failures: failed ? debugLogs(logs.join("\n"), t.idl, program).failures : [],
        accounts: accounts.map((key, i) => ({ key, before: before[i], after: after[i] })),
      };
    },
  };
}
