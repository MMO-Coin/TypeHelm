// Capture the generated client's actual simulation request. These vectors need no validator, signing key or SBF toolchain.
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
} from "@solana/kit";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildIdl } from "../../src/compiler/idl.js";
import { generate } from "../../src/compiler/index.js";
import { writeClient } from "../../src/tools/clientgen.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(root, "test/fixtures/transactions/v0.json"), "utf8"));
const owner = address(fixture.owner);
const payer = address(fixture.payer);
const pda = address(fixture.pda);
const lifetime = { blockhash: blockhash(fixture.blockhash), lastValidBlockHeight: 700n };
type Counter = typeof import("../golden/counter.client.js").counter;
let counter: Counter;
let out: string;

beforeAll(async () => {
  mkdirSync(path.join(root, "target"), { recursive: true });
  out = mkdtempSync(path.join(root, "target", "v0-baseline-"));
  const { model } = generate(path.join(root, "examples/counter.ts"));
  const file = writeClient(buildIdl(model, fixture.program), path.join(out, "counter.client.ts")).path;
  counter = (await import(pathToFileURL(file).href)).counter;
});
afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

const reply = <T>(value: T) => ({ send: async () => ({ value }) });

async function checkSimulation(feePayer: Address, instructions: Instruction[], vector: "ownerPays" | "sponsored" | "batch") {
  const expected = fixture[vector];
  const simulateTransaction = vi.fn((_wire: string, _options: unknown) => reply({ err: null, logs: ["ok"], unitsConsumed: 321n, returnData: null }));
  const rpc = { getLatestBlockhash: () => reply(lifetime), simulateTransaction };
  const result = await counter.simulate(rpc as unknown as Parameters<Counter["simulate"]>[0], feePayer, instructions);
  expect(result).toMatchObject({ err: null, logs: ["ok"], unitsConsumed: 321n, returnData: null });
  expect(simulateTransaction).toHaveBeenCalledTimes(1);
  const [wire, options] = simulateTransaction.mock.calls[0]!;
  expect(options).toMatchObject({ encoding: "base64", sigVerify: false, replaceRecentBlockhash: true });

  // TypeHelm has no version argument today. Compare its default to Kit's explicit v0 and to frozen bytes independently.
  const explicit = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    compileTransaction,
  );
  expect(wire).toBe(getBase64EncodedWireTransaction(explicit));
  const bytes = Buffer.from(wire, "base64");
  expect(bytes.length).toBe(expected.wireLength);
  const tx = getTransactionDecoder().decode(bytes);
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  expect(message.version).toBe(fixture.version);
  if (message.version !== 0) throw new Error("Expected a v0 message");
  expect(message.header).toEqual(expected.header);
  expect(message.staticAccounts).toEqual(expected.staticAccounts);
  expect(Object.keys(tx.signatures)).toEqual(expected.staticAccounts.slice(0, expected.header.numSignerAccounts));
  expect(Object.values(tx.signatures).every((sig) => sig === null)).toBe(true);
  expect(message.instructions.map((ix) => message.staticAccounts[ix.programAddressIndex])).toEqual(expected.instructionOrder);
  expect(Buffer.from(tx.messageBytes).toString("base64")).toBe(expected.messageBase64);
}

describe("generated transactions: v0 wire baseline", () => {
  it("keeps a single signature slot when the authority pays", async () => {
    const ix = await counter.increment({ authority: owner, counter: pda }, { by: 5n });
    await checkSimulation(owner, [ix], "ownerPays");
  });

  it("keeps the fee payer first and the separate authority readonly", async () => {
    const ix = await counter.increment({ authority: owner, counter: pda }, { by: 5n });
    await checkSimulation(payer, [ix], "sponsored");
  });

  it("preserves the budget instruction, derived PDA, writable signer promotion and remaining account", async () => {
    // SetComputeUnitLimit(400_000), supplied by the caller.
    const budget = { programAddress: address("ComputeBudget111111111111111111111111111111"), data: Uint8Array.of(2, 128, 26, 6, 0) };
    const init = await counter.initialize({ authority: owner });
    expect(init.accounts?.[1]?.address).toBe(pda);
    const extra = { address: address(fixture.extra), role: AccountRole.READONLY };
    const inc = await counter.increment({ authority: owner, counter: pda }, { by: 5n }, [extra]);
    await checkSimulation(payer, [budget, init, inc], "batch");
  });
});
