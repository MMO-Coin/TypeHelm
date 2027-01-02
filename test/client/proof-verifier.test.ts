import { AccountRole, getAddressEncoder, getProgramDerivedAddress, type Address, type Instruction } from "@solana/kit";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildIdl } from "../../src/compiler/idl.js";
import { generate } from "../../src/compiler/index.js";
import { encodeBinaryMetadata } from "../../src/proofs/metadata.js";
import { writeClient } from "../../src/tools/clientgen.js";
import { fixture, parseProof, standard } from "../proof-f1.js";
import { compactStandard, key, selectors } from "../proof-f2.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const program = key(100);
const authority = key(1);
const file = path.join(root, "test/fixtures/proof-f2.ts");
type Builder = (accounts: { aAuthority: Address }, args: Record<string, unknown>) => Promise<Instruction>;
let client: Record<string, Builder>;
let out: string;
beforeAll(async () => {
  mkdirSync(path.join(root, "target"), { recursive: true });
  out = mkdtempSync(path.join(root, "target", "proof-f2-"));
  const idl = buildIdl(generate(file).model, program);
  const source = writeClient({ ...idl, metadata: { ...idl.metadata, name: "verifier" } }, path.join(out, "verifier.client.ts")).path;
  client = (await import(pathToFileURL(source).href)).verifier;
});
afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

describe("generated F2 verifier instructions", () => {
  it("retains the F1 data and ClaimRecord layout in the new verifier", async () => {
    const old = buildIdl(generate(path.join(root, "test/fixtures/proof-f1.ts")).model, program);
    const next = buildIdl(generate(file).model, program);
    expect(next.accounts?.find((a) => a.name === "ClaimRecord")).toEqual(old.accounts?.[0]);
    expect(next.types?.find((t) => t.name === "ClaimRecord")).toEqual(old.types?.find((t) => t.name === "ClaimRecord"));
    const proof = parseProof(standard);
    const ix = await client.claim({ aAuthority: authority }, { ...proof, metadata: proof.metadata.toString("utf8") });
    expect(Buffer.from(ix.data!)).toEqual(Buffer.concat([Buffer.from(fixture.discriminator), standard]));
  });
  it.each([false, true])("derives the signer-bound PDAs and writes compact bytes for binary=%s", async (binary) => {
    const metadata = binary
      ? encodeBinaryMetadata({ version: 1, sourceId: 1n, observationSequence: 2n, observedSlot: 3n, payload: Buffer.alloc(0) })
      : "m".repeat(32);
    const name = binary ? "claimCompactBinary" : "claimCompact";
    const ix = await client[name]({ aAuthority: authority }, { ...selectors, metadata, siblings: parseProof(standard).siblings });
    const disc = createHash("sha256")
      .update(binary ? "global:claim_compact_binary" : "global:claim_compact")
      .digest()
      .subarray(0, 8);
    const expected = Buffer.from(compactStandard);
    if (typeof metadata !== "string") expected.set(metadata, 24);
    expect(Buffer.from(ix.data!)).toEqual(Buffer.concat([disc, expected]));
    const derive = async (label: string, address: Address) =>
      (await getProgramDerivedAddress({ programAddress: program, seeds: [Buffer.from(label), getAddressEncoder().encode(address)] }))[0];
    const record = await derive("f1", authority);
    expect(ix.accounts).toEqual([
      { address: authority, role: AccountRole.READONLY_SIGNER },
      { address: record, role: AccountRole.WRITABLE },
      { address: await derive("market-evidence", record), role: AccountRole.READONLY },
    ]);
  });
});

describe("hash arguments in the compiler", () => {
  const compile = (params: string, body: string) =>
    generate(file, {
      files: new Map([
        [
          file,
          'import { type Hash, type Vec, type u8, type u16, sha256, keccak256, instructionData } from "typesol"; export function check(' +
            params +
            "): Hash { " +
            body +
            " }",
        ],
      ]),
    });
  it("accepts read-only u8 views and bounded instruction slices", () => {
    expect(() => compile("data: Vec<u8>", "const raw=instructionData(); return sha256(data,keccak256(raw.slice(8n)));")).not.toThrow();
  });
  it.each(["Vec<u16>", "Vec<Hash>", "Vec<u8> | null"])("refuses ambiguous byte encoding for %s", (type) => {
    expect(() => compile("data: " + type, "return keccak256(data);")).toThrow();
  });
});
