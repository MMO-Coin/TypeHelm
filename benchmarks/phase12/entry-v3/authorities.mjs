import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import {
  AccountRole,
  getAddressEncoder,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { build } from "../../../dist/compiler/index.js";

// Change every byte of each token owner, including the owner checked
// through the shared suffix. Check success, rejection and unchanged data.
const root = process.argv[2];
assert(root, "Pass the scratch directory from optimize.py --entry-v3");
const work = mkdtempSync(join(tmpdir(), "typehelm-authorities-"));
const payer = await generateKeyPairSigner();
const programAddress = (await generateKeyPairSigner()).address;
const keys = await Promise.all(Array.from({ length: 4 }, async () => (await generateKeyPairSigner()).address));
const tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
let calls = 0;

async function verify(profile, small) {
  const src = readFileSync(join(root, profile, "src/full.ts"), "utf8");
  const flags = src.slice(src.indexOf("const OPTIMIZE_CU"));
  assert(flags.includes("SBPF_V3_ENTRY"));
  const file = join(work, "authorities.ts");
  writeFileSync(
    file,
    `import {type Signer,type Mut,type TokenAccount,require} from "typehelm";
export function checkOwners(user:Signer,a:Mut<TokenAccount>,b:Mut<TokenAccount>,c:Mut<TokenAccount>,d:Mut<TokenAccount>):void{
 require(a.owner===user.key && b.owner===user.key && c.owner===a.key && d.owner===a.key,"wrong owner");
}
${flags}
${small ? "const SBPF_V3_SMALL=true;" : ""}
`,
  );
  const { manifest, idl, soPath } = build(file, work, programAddress, { sbpf: "v3" });
  assert.equal(manifest.directV3?.status, "direct");
  const svm = new LiteSVM();
  svm.addProgramFromFile(programAddress, soPath);
  svm.airdrop(payer.address, lamports(10000000000n));
  const instruction = {
    programAddress,
    accounts: [{ address: payer.address, role: AccountRole.WRITABLE_SIGNER }, ...keys.map((address) => ({ address, role: AccountRole.WRITABLE }))],
    data: Buffer.from(idl.instructions[0].discriminator),
  };
  for (const side of [0, 1, 2, 3])
    for (let byte = -1; byte < 32; byte++) {
      const records = keys.map((address, i) => {
        const data = Buffer.alloc(165);
        data.fill(0x21, 0, 32);
        data.set(getAddressEncoder().encode(i < 2 ? payer.address : keys[0]), 32);
        data[108] = 1;
        if (i === side && byte >= 0) data[32 + byte] ^= 128;
        svm.setAccount({ address, data: new Uint8Array(data), executable: false, lamports: lamports(10000000n), space: 165n, programAddress: tokenProgram });
        return data;
      });
      const tx = await pipe(
        createTransactionMessage({ version: 0 }),
        (msg) => setTransactionMessageFeePayerSigner(payer, msg),
        (msg) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(msg),
        (msg) => appendTransactionMessageInstructions([instruction], msg),
        (msg) => signTransactionMessageWithSigners(msg),
      );
      const result = svm.sendTransaction(tx);
      svm.expireBlockhash();
      if (byte >= 0) {
        assert(result instanceof FailedTransactionMetadata);
        assert.match(String(result.err()), /Custom\D*6000\b/);
      } else assert(!(result instanceof FailedTransactionMetadata), `unexpected rejection at byte ${byte}`);
      for (const [i, key] of keys.entries()) assert.deepEqual(Buffer.from(svm.getAccount(key).data), records[i]);
      calls++;
    }
}
try {
  for (const profile of ["checked", "compact"]) for (const small of [false, true]) await verify(profile, small);
  assert.equal(calls, 528);
  console.log(`${calls} owner comparisons passed`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
