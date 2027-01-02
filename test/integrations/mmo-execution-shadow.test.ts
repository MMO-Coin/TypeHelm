import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { applicationInstructions, compareShadow, digest, shadowInstructions, type ShadowRow } from "../../scripts/mmo-shadow.ts";
import { address } from "@solana/kit";
import { privateInputs, runShadow, setupModule } from "../../scripts/qualify-mmo-execution.ts";
import { key } from "../proof-f2.js";
import { refund } from "../fixtures/production/operations.js";

function fixture(): ShadowRow[] {
  const load = (name: string) => JSON.parse(readFileSync(new URL("../fixtures/production/mmo-" + name + ".json", import.meta.url), "utf8"));
  const operations: { action: string; subject: number; recipient: number; amount: string; nonce: string }[] = load("operations");
  const results: ({ action: string; error: number | null } & Record<keyof ShadowRow["effects"], string>)[] = load("effects");
  expect(results.length).toBe(operations.length);
  let state = digest("initial");
  return operations.map(({ action, subject, recipient, amount, nonce }, i) => {
    const result = results[i];
    expect(result.action).toBe(action);
    const operation = { ...refund, action, subject: key(subject), beneficiary: key(recipient), nonce: BigInt(nonce) };
    const payer = key(7);
    const instructions = applicationInstructions([
      {
        programAddress: operation.programAddress,
        accounts: [
          { address: operation.subject, role: 1 },
          { address: operation.beneficiary, role: 1 },
        ],
        data: Uint8Array.of(i),
      },
    ]);
    const before = state;
    if (result.error === null) state = digest([before, action, result]);
    return {
      action,
      operation,
      amount: BigInt(amount),
      payer,
      signers: [payer],
      instructions,
      before,
      after: state,
      effects: {
        lamports: BigInt(result.lamports),
        tokens: BigInt(result.tokens),
        refund: BigInt(result.refund),
        sponsorReturn: BigInt(result.sponsorReturn),
        outstanding: BigInt(result.outstanding),
        fee: BigInt(result.fee),
      },
      outcome: result.error === null ? "completed" : "rejected",
      error: result.error,
      signature: "local-signature",
      blockhash: "local-blockhash",
    };
  });
}
it("compares both axes without disclosing wire material or economic inputs", () => {
  const a = fixture(),
    b = structuredClone(a),
    c = structuredClone(a);
  b[2].signature = "fresh";
  c[3].blockhash = "recent";
  const result = compareShadow(a, b, "A/B");
  expect(compareShadow(b, c, "B/C")).toEqual(result);
  expect(result).toEqual({ count: 4, completed: 3, rejected: 1, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  for (const text of [a[1].amount.toString(), a[0].payer, "local-signature", "local-blockhash"]) expect(JSON.stringify(result)).not.toContain(text);
});
it.each([
  "amount",
  "payer",
  "beneficiary",
  "program",
  "nonce",
  "subject",
  "scope",
  "signer",
  "role",
  "address",
  "data",
  "account-order",
  "order",
  "lamports",
  "tokens",
  "refund",
  "sponsorReturn",
  "outstanding",
  "fee",
  "before",
  "after",
  "outcome",
  "error",
  "duplicate",
  "omitted",
])("rejects changed %s", (field) => {
  const a = fixture(),
    b = structuredClone(a);
  const row = b[1],
    ix = row.instructions[0];
  switch (field) {
    case "amount":
      row.amount++;
      break;
    case "payer":
      row.payer = key(77);
      break;
    case "beneficiary":
    case "subject":
    case "scope":
      row.operation = { ...row.operation, [field]: key(77) };
      break;
    case "nonce":
      row.operation = { ...row.operation, nonce: 1n };
      break;
    case "program":
      ix.program = key(77);
      break;
    case "signer":
      row.signers = [key(77)];
      break;
    case "role":
      ix.accounts[0].role = 3;
      break;
    case "address":
      ix.accounts[1].address = key(77);
      break;
    case "data":
      ix.data = "ff";
      break;
    case "account-order":
      ix.accounts.reverse();
      break;
    case "order":
      b.reverse();
      break;
    case "lamports":
    case "tokens":
    case "refund":
    case "sponsorReturn":
    case "outstanding":
    case "fee":
      row.effects[field]++;
      break;
    case "before":
    case "after":
      row[field] = digest("changed");
      break;
    case "outcome":
      row.outcome = "rejected";
      break;
    case "error":
      b[0].error = 6002;
      break;
    case "duplicate":
      a.push(a[0]);
      b.push(b[0]);
      break;
    case "omitted":
      b.pop();
      break;
  }
  expect(() => compareShadow(a, b, "A/B")).toThrow(/A\/B/);
  expect(() => compareShadow(a, b, "B/C")).toThrow(/B\/C/);
});
it("does not run private tests by accident or silently accept a partial environment", () => {
  expect(privateInputs({})).toBeNull();
  expect(() => privateInputs({ TYPEHELM_MMO_ROOT: "app" })).toThrow();
  expect(() => privateInputs({ TYPEHELM_MMO_BASELINE: "baseline" })).toThrow();
  const module = "async function setup(venue) { const env = fixture(venue) }\nif (process.env.MMO_FEE === '1') run()";
  expect(setupModule(module)).not.toContain("run()");
  expect(() => setupModule(module.replace("setup", "changed"))).toThrow();
  expect(() => setupModule("test('other')\n" + module)).toThrow();
});
it("accepts one SDK compute limit but rejects altered order, duplicates, bids and extra transfers", () => {
  const a = { programAddress: key(1) },
    b = { programAddress: key(2) };
  const limit = { programAddress: address("ComputeBudget111111111111111111111111111111"), data: Uint8Array.of(2, 0, 1, 0, 0) };
  expect(shadowInstructions([a, b, limit], [a, b], true).computeUnits).toBe(256);
  expect(() => shadowInstructions([limit, a, b], [a, b], false)).toThrow();
  for (const packets of [
    [b, a],
    [a, b, limit, limit],
    [a, b, { ...limit, data: Uint8Array.of(3, 0, 0, 0, 0) }],
    [a, b, { ...limit, data: Uint8Array.of(2, 0, 0, 0, 0) }],
    [a, b, a],
  ])
    expect(() => shadowInstructions(packets, [a, b], true)).toThrow();
});
const input = privateInputs(process.env);
if (input)
  it("compares two strict compiler builds and three isolated banks", () => {
    const report = runShadow(input);
    expect(report.programs).toBe(8);
    expect(report.compiler).toEqual(report.execution);
    expect(report.execution).toMatchObject({ count: 4, rejected: 1, completed: 3 });
    expect(report.input).toMatch(/^[0-9a-f]{64}$/);
  }, 620000);
