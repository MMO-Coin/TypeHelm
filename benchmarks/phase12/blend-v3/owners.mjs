import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressDecoder,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { build } from "../../../dist/compiler/index.js";

// Verify every possible first mismatching word and a program id whose
// first 24 bytes are zero. The same record must still produce 3012 when
// the System Program owns it and the balance is empty.
const root = process.argv[2];
assert(root, "Pass the scratch directory from optimize.py --blend-v3");
const work = mkdtempSync(join(tmpdir(), "typehelm-owners-"));
const payer = await generateKeyPairSigner();
const cell = (await generateKeyPairSigner()).address;
const address = (bytes) => getAddressDecoder().decode(bytes);
const system = address(Buffer.alloc(32));
let calls = 0;

async function verify(profile, layout, prefix) {
  const raw = layout === "raw";
  const second = layout === "secondary";
  const id = Buffer.alloc(32);
  id.fill(57, prefix);
  const programAddress = address(id);
  const src = readFileSync(join(root, profile, "src/full.ts"), "utf8");
  const flags = src.slice(src.indexOf("const OPTIMIZE_CU"));
  assert(flags.includes("SBPF_V3_BLEND"));
  const file = join(work, "owners.ts");
  writeFileSync(
    file,
    `import {type Mut,type Signer,type u64} from "typehelm";
export interface State { value:u64; }
export function store(${second ? "payer:Signer," : ""}cell:Mut<State>,amount:u64):void {cell.value=amount;}
${flags}
${raw ? "const SBPF_V3_RAW=true;" : ""}
`,
  );
  const { manifest, idl, soPath } = build(file, work, programAddress, { sbpf: "v3" });
  assert.equal(manifest.directV3?.status, "direct");
  const svm = new LiteSVM();
  svm.addProgramFromFile(programAddress, soPath);
  svm.airdrop(payer.address, lamports(10000000000n));
  const state = Buffer.from([...idl.accounts[0].discriminator, ...Buffer.alloc(8)]);
  async function run(owner, expected, balance = 10000000n) {
    svm.setAccount({
      address: cell,
      data: new Uint8Array(state),
      executable: false,
      programAddress: owner,
      lamports: lamports(balance),
      space: BigInt(state.length),
    });
    const instruction = {
      programAddress,
      accounts: [
        ...(second ? [{ address: payer.address, role: AccountRole.READONLY_SIGNER, signer: payer }] : []),
        { address: cell, role: AccountRole.WRITABLE },
      ],
      data: Buffer.from([...idl.instructions[0].discriminator, 1, 0, 0, 0, 0, 0, 0, 0]),
    };
    const tx = await pipe(
      createTransactionMessage({ version: 0 }),
      (msg) => setTransactionMessageFeePayerSigner(payer, msg),
      (msg) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(msg),
      (msg) => appendTransactionMessageInstructions([instruction], msg),
      (msg) => signTransactionMessageWithSigners(msg),
    );
    const result = svm.sendTransaction(tx);
    svm.expireBlockhash();

    if (expected) {
      assert(result instanceof FailedTransactionMetadata);
      const code = Number(String(result.err()).match(/Custom\D*(\d+)/)?.[1]);
      assert.equal(code, expected, `${layout} expected ${expected}, got ${result.err()}`);
      if (balance) assert.deepEqual(Buffer.from(svm.getAccount(cell).data), state);
    } else {
      assert(!(result instanceof FailedTransactionMetadata));
      assert.equal(Buffer.from(svm.getAccount(cell).data).readBigUInt64LE(state.length - 8), 1n);
    }
    calls++;
  }
  await run(programAddress, 0);
  await run(system, 3007);
  for (let i = 0; i < 32; i += 8) {
    const other = Buffer.from(id);
    other[i] ^= 1;
    await run(address(other), 3007);
  }
  if (!raw) await run(system, 3012, 0n);
}

try {
  for (const profile of ["checked", "compact"])
    for (const layout of ["raw", "tagged", "secondary"]) for (const prefix of [0, 24]) await verify(profile, layout, prefix);
  assert.equal(calls, 80);
  console.log(`${calls} owner checks passed`);
} finally {
  rmSync(work, { force: true, recursive: true });
}
