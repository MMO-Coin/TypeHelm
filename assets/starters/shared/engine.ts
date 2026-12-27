import {
  type Address,
  assertIsFullySignedTransaction,
  type Instruction,
  appendTransactionMessageInstruction,
  compileTransaction,
  createTransactionMessage,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  signTransaction,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";
import type { TestProgram } from "typehelm/testing";
import * as generated from "../target/__PROGRAM__/__PROGRAM__.client.ts";

// TypeHelm derives the export name from the program name, including reserved words.
type Client = Extract<(typeof generated)[keyof typeof generated], { address: Address }>;
const found = Object.values(generated).find(
  (v): v is Client => typeof v === "object" && v !== null && "address" in v && v.address === generated.PROGRAM_ADDRESS,
);
if (!found) throw Error("Rebuild the generated client with npm run build.");
export const client = found;

export function read<T>(t: TestProgram, address: Address, codec: { decode: (data: Uint8Array) => T }) {
  const account = t.svm.getAccount(address);
  if (!account.exists) return null;
  if (account.programAddress !== client.address) throw Error("Unexpected account owner");
  return codec.decode(new Uint8Array(account.data));
}

export function action(label: string, fields: Record<string, number>, instruction: (args: bigint[]) => Promise<Instruction>) {
  return { label, fields, instruction };
}
export type Actions = Record<string, ReturnType<typeof action>>;

export function engine(t: TestProgram, user: Address, actions: Actions) {
  let pending: Transaction | undefined;
  function submit(signed: Transaction) {
    const request = pending;
    pending = undefined;
    if (!request || !Buffer.from(request.messageBytes).equals(Buffer.from(signed.messageBytes))) throw Error("Transaction changed. Try again.");
    assertIsFullySignedTransaction(signed);
    const result = t.svm.sendTransaction(signed);
    t.svm.expireBlockhash();
    const receipt = t.ok(result);
    return { units: receipt.computeUnitsConsumed(), logs: receipt.logs() };
  }
  return {
    async prepare(key: string, values: string[], wallet?: KeyPairSigner) {
      pending = undefined;
      if (!Object.hasOwn(actions, key)) throw Error("Unknown instruction");
      const spec = actions[key];
      if (!Array.isArray(values) || values.length !== Object.keys(spec.fields).length) throw Error("Check the number of inputs");
      const args = values.map((value) => {
        if (typeof value !== "string" || !/^[0-9]{1,20}$/.test(value) || BigInt(value) > 18446744073709551615n)
          throw Error("Enter whole numbers in the u64 range");
        return BigInt(value);
      });
      const ix = await spec.instruction(args);
      if (ix.programAddress !== t.programId) throw Error("Client and program addresses differ. Rebuild.");
      // Use the same v0 wire format as typehelm/testing. No RPC or broadcast.
      pending = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(user, m),
        (m) => t.svm.setTransactionMessageLifetimeUsingLatestBlockhash(m),
        (m) => appendTransactionMessageInstruction(ix, m),
        compileTransaction,
      );
      if (wallet) return submit(await signTransaction([wallet.keyPair], pending));
      return { unsigned: Buffer.from(getTransactionEncoder().encode(pending)).toString("base64") };
    },
    submit(wire: string) {
      return submit(getTransactionDecoder().decode(Buffer.from(wire, "base64")));
    },
    advance(slots: number) {
      pending = undefined;
      t.warp({ slot: t.svm.getClock().slot + BigInt(slots) });
    },
  };
}
