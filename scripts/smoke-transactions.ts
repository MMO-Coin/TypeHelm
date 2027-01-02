/** Qualify the installed validator on loopback with disposable keys and a fresh ledger. */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BorshCoder, type Idl } from "@anchor-lang/core";
import {
  appendTransactionMessageInstruction,
  createSolanaRpc,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type Signature,
} from "@solana/kit";
import { build } from "../dist/compiler/index.js";
import { writeClient } from "../dist/tools/clientgen.js";
import {
  clientTransactionOptions,
  inspectTransactionCapabilities,
  prepareTransaction,
  readTransaction,
  signPreparedTransaction,
  submitAndConfirmTransaction,
} from "../dist/transactions.js";
import { parseProof, rootFor, standard } from "../test/proof-f1.ts";

const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 1 && args[0] === "--allow-v0-only"), "Usage: pnpm smoke:transactions [--allow-v0-only]");
const root = fileURLToPath(new URL("../", import.meta.url));
const rpc = createSolanaRpc("http://127.0.0.1:18961");
const validator = "solana-test-validator";
console.log(execFileSync(validator, ["--version"], { encoding: "utf8" }).trim());

async function qualify(out: string) {
  const payer = await generateKeyPairSigner();
  const owner = await generateKeyPairSigner();
  async function program(name: string, fixture = name) {
    const id = (await generateKeyPairSigner()).address;
    const compiled = build(path.join(root, "test/fixtures", fixture + ".ts"), path.join(out, name), id);
    const idl = { ...compiled.idl, metadata: { ...compiled.idl.metadata, name } };
    const file = writeClient(idl, path.join(out, name + ".client.ts")).path;
    return { id, so: compiled.soPath, client: (await import(pathToFileURL(file).href))[name], idl };
  }
  const sdk = await program("sdk");
  const f1 = await program("feasibility", "proof-f1");
  const ownerKey = Buffer.from(getAddressEncoder().encode(owner.address));
  const [record] = await getProgramDerivedAddress({ programAddress: f1.id, seeds: ["f1", ownerKey] });
  const proof = parseProof(standard);
  const coder = new BorshCoder(f1.idl as unknown as Idl);
  const data = await coder.accounts.encode("ClaimRecord", {
    authority: { toBuffer: () => ownerKey },
    network: [...proof.network],
    market: [...proof.market],
    checkpoint: [...proof.checkpoint],
    root: [...rootFor(owner.address)],
    depth: proof.siblings.length,
    tree_version: 1,
    claimed: false,
  });
  function seed(pubkey: Address, owner: string, bytes: Buffer) {
    const file = path.join(out, pubkey + ".json");
    const account = { lamports: 100_000_000, data: [bytes.toString("base64"), "base64"], owner, executable: false, rentEpoch: 0, space: bytes.length };
    writeFileSync(file, JSON.stringify({ pubkey, account }));
    return ["--account", pubkey, file];
  }
  const child = spawn(
    validator,
    [
      "--quiet",
      "--ledger",
      path.join(out, "ledger"),
      "--bind-address",
      "127.0.0.1",
      "--rpc-port",
      "18961",
      "--faucet-port",
      "19961",
      "--gossip-port",
      "18970",
      "--dynamic-port-range",
      "18971-19030",
      "--mint",
      (await generateKeyPairSigner()).address,
      "--bpf-program",
      sdk.id,
      sdk.so,
      "--bpf-program",
      f1.id,
      f1.so,
      ...seed(payer.address, "11111111111111111111111111111111", Buffer.alloc(0)),
      ...seed(owner.address, "11111111111111111111111111111111", Buffer.alloc(0)),
      ...seed(record, f1.id, data),
    ],
    { stdio: "inherit", cwd: out },
  );
  const stopped = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const stop = () => {
    child.kill("SIGTERM");
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    // Let the validator root its first banks before checking finalized feature state or sending once.
    const ready = AbortSignal.timeout(90000);
    for (;;) {
      ready.throwIfAborted();
      assert(child.exitCode === null && child.signalCode === null, "Local validator exited during startup");
      try {
        if ((await rpc.getHealth().send({ abortSignal: ready })) === "ok" && (await rpc.getSlot({ commitment: "finalized" }).send({ abortSignal: ready })) > 0n)
          break;
      } catch {
        /* The RPC starts after genesis. */
      }
      await delay(300);
    }
    // Check the random genesis accounts before treating the endpoint as our disposable validator.
    const expectedGenesisHash = await rpc.getGenesisHash().send();
    assert((await rpc.getAccountInfo(sdk.id, { encoding: "base64" }).send()).value?.executable);
    assert.equal((await rpc.getAccountInfo(record, { encoding: "base64" }).send()).value?.owner, f1.id);
    for (const signer of [owner, payer]) assert.equal((await rpc.getBalance(signer.address).send()).value, 100_000_000n);
    const c = sdk.client;
    const [tally] = await c.pdas.tally({ owner });
    // Only this isolated harness opts in to probing submission on a previously untested node.
    const options = (version: 0 | 1) => ({
      version,
      expectedGenesisHash,
      rpcEvidence: { rpc, genesisHash: expectedGenesisHash, version, operations: { submit: true, confirm: true } },
    });
    await c.sendInstructions({ rpc }, payer, [await c.open({ owner })], clientTransactionOptions(options(0)));
    console.log("PASS generated v0 sponsored initialization");

    async function history(signature: Signature, maxSupportedTransactionVersion: 0 | 1) {
      const abortSignal = AbortSignal.timeout(15000);
      for (;;) {
        const tx = await readTransaction(rpc, signature, { expectedGenesisHash, maxSupportedTransactionVersion, abortSignal });
        if (tx) {
          assert.equal(tx.err, null);
          return tx;
        }
        await delay(250);
      }
    }

    // Produce an independent legacy reference with Kit. TypeHelm only reads this format.
    const total: Instruction = await c.total({ tally });
    const lifetime = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const legacy = await pipe(
      createTransactionMessage({ version: "legacy" }),
      (t) => setTransactionMessageFeePayerSigner(payer, t),
      (t) => setTransactionMessageLifetimeUsingBlockhash(lifetime.value, t),
      (t) => appendTransactionMessageInstruction(total, t),
      (t) => signTransactionMessageWithSigners(t),
    );
    const id = await rpc.sendTransaction(getBase64EncodedWireTransaction(legacy), { encoding: "base64", preflightCommitment: "confirmed" }).send();
    assert.equal(id, getSignatureFromTransaction(legacy));
    assert.equal((await history(id, 0)).version, "legacy");
    console.log("PASS legacy history");

    async function exercise(version: 0 | 1) {
      const config = options(version);
      const transactions = clientTransactionOptions(config);
      const instructions: Instruction[] = [await c.add({ owner, tally }, { by: 3n }), await c.addCpi({ owner, tally }, { by: 4n })];
      if (version === 1) {
        const claim = await f1.client.claim({ authority: owner, record }, { ...proof, metadata: proof.metadata.toString("utf8") });
        assert.deepEqual(Buffer.from(claim.data).subarray(8), standard);
        instructions.push(claim);
      }
      const bid = version === 1 ? { version, priorityFeeLamports: 500n } : { version };
      const request = { ...bid, instructions, feePayer: payer.address, maxTransactionFeeLamports: 100_000n };
      const plan = await prepareTransaction(rpc, request, config);
      assert(plan.transactionFeeLamports !== null && plan.transactionFeeLamports > 0n);
      assert.deepEqual(plan.signerAddresses, [payer.address, owner.address]);
      await assert.rejects(signPreparedTransaction(plan, [payer]), { code: "MISSING_REQUIRED_SIGNER" });
      const signed = await signPreparedTransaction(plan, [payer, owner]);
      const wire = getTransactionEncoder().encode(signed);
      assert.equal(wire.length, plan.size.wireBytes);
      assert(version === 0 ? wire.length <= 1232 : wire.length > 1232 && wire.length <= 4096);
      const receipt = await submitAndConfirmTransaction(plan, signed, config);
      assert.equal(receipt.signature, getSignatureFromTransaction(signed));
      const tx = await history(receipt.signature, version);
      assert(tx.meta);
      assert.equal(tx.version, version);
      assert.equal(tx.slot, receipt.slot);
      assert.equal(tx.meta.fee, plan.transactionFeeLamports);
      assert.deepEqual(getTransactionEncoder().encode(tx), wire);
      const before = version === 0 ? 0n : 7n;
      assert.deepEqual(
        c.eventsOf(tx).map((event: { data: { count: bigint } }) => event.data.count),
        [before + 3n, before + 7n],
      );
      assert.equal(await c.views.total(rpc, payer.address, { tally }, transactions), before + 7n);
      if (version === 1) {
        assert.equal(tx.transactionConfig?.priorityFeeLamports, 500n);
        assert.equal((await f1.client.accounts.ClaimRecord.fetch(rpc, record)).claimed, true);
        const unauthorized = await c.add({ owner: payer, tally }, { by: 1n });
        await assert.rejects(c.sendInstructions({ rpc }, payer, [unauthorized], transactions), { code: "SIMULATION_FAILED" });
        const id = await c.sendInstructions({ rpc }, payer, [instructions[0]], transactions);
        assert.equal((await history(id, version)).version, version);
        assert.equal(await c.views.total(rpc, payer.address, { tally }, transactions), 17n);
        console.log("PASS generated v1 sponsored send and unauthorized owner rejection");
      }
      console.log("PASS", { version, wireBytes: wire.length, fee: tx.meta.fee, slot: tx.slot, signature: receipt.signature });
      return plan;
    }
    const v0 = await exercise(0);
    const { cluster } = await inspectTransactionCapabilities(rpc, options(1));
    const plans = [v0];
    if (cluster === "supported") plans.push(await exercise(1));
    else {
      console.log("SKIP v1, local activation is " + cluster);
      assert(args.includes("--allow-v0-only") && cluster === "unsupported", "A validator with active v1 is required");
    }

    // Wait for real expiry. Signing must stop before a key is used.
    const deadline = AbortSignal.timeout(150000);
    for (const plan of plans) {
      while ((await rpc.getBlockHeight({ commitment: "confirmed" }).send({ abortSignal: deadline })) <= plan.lastValidBlockHeight) await delay(500);
      await assert.rejects(signPreparedTransaction(plan, [payer, owner]), { code: "BLOCKHASH_EXPIRED" });
      console.log("PASS blockhash expiry before signing v" + plan.version);
    }
  } finally {
    stop();
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    await stopped;
    clearTimeout(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

mkdirSync(path.join(root, "target"), { recursive: true });
const out = mkdtempSync(path.join(root, "target", "smoke-transactions-"));
try {
  await qualify(out);
} finally {
  rmSync(out, { recursive: true, force: true });
}
