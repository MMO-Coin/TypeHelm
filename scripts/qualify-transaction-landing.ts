/** Offline faults by default. The validator mode uses only a new loopback ledger. */
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AccountRole, address, createSolanaRpc, generateKeyPairSigner, type Base64EncodedWireTransaction } from "@solana/kit";
import { createLandingCoordinator, createMemoryOperationStore, resumeLandingExecution, type TransactionCoordinatorOptions } from "@typehelm/cli/execution";
import { estimatePriorityFee } from "@typehelm/cli/compute";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
assert(args.every((a) => a === "--validator" || a === "--allow-v0-only"));
const dir = mkdtempSync(join(tmpdir(), "typehelm-landing-"));

function scenarios() {
  const suites = ["transaction-landing.test.ts", "rpc-disagreement.test.ts"];
  const path = join(dir, "landing.json");
  const run = spawnSync(
    process.execPath,
    ["node_modules/vitest/vitest.mjs", "run", ...suites.map((s) => "test/integrations/" + s), "--maxWorkers=1", "--reporter=json", "--outputFile=" + path],
    { cwd: root, encoding: "utf8", timeout: 180000 },
  );
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr.slice(-1200));
  const report = JSON.parse(readFileSync(path, "utf8"));
  assert(report.success);
  assert.deepEqual(report.testResults.map((s: { name: string }) => basename(s.name)).sort(), suites.sort());
  const tests = report.testResults.flatMap((s: { assertionResults: unknown[] }) => s.assertionResults);
  assert(tests.length >= 28 && tests.every((t: { status: string }) => t.status === "passed"));
  for (const title of [
    "reproduces the interrupted validator run with a stale simulation then a delayed signing wallet",
    "reconciles a late v1 inclusion after an expired rebroadcast check",
    "uses verified read-only failover after a dropped acknowledgement",
  ])
    assert(
      tests.some((test: { title: string }) => test.title === title),
      "Missing landing case " + title,
    );
  const samples = [0n, 12n, 0n, 7n, 9n, 500n].map((prioritizationFee, i) => ({ prioritizationFee, slot: 100n - BigInt(i === 5 ? 40 : i) }));
  const market = { lookbackSlots: 40, minSamples: 5, percentile: 50 };
  assert.throws(() => estimatePriorityFee(samples.slice(0, 4), 100n, market));
  const quote = estimatePriorityFee(samples, 100n, market);
  assert.equal(quote.sampleCount, 5);
  assert.equal(quote.microLamportsPerCU, 7n);
  assert.equal(
    estimatePriorityFee(
      samples.map((s) => ({ ...s, prioritizationFee: 0n })),
      100n,
      market,
    ).microLamportsPerCU,
    0n,
  );
  return { passed: tests.length, market };
}

async function validator() {
  const binary = "solana-test-validator";
  const release = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
  const payer = await generateKeyPairSigner();
  const beneficiary = (await generateKeyPairSigner()).address;
  const system = address("11111111111111111111111111111111");
  const file = join(dir, "payer.json");
  writeFileSync(
    file,
    JSON.stringify({ pubkey: payer.address, account: { lamports: 100000000, data: ["", "base64"], executable: false, owner: system, space: 0, rentEpoch: 0 } }),
  );
  const node = spawn(
    binary,
    [
      "--quiet",
      "--ledger",
      join(dir, "ledger"),
      "--bind-address",
      "127.0.0.1",
      "--rpc-port",
      "19361",
      "--faucet-port",
      "19365",
      "--gossip-port",
      "19370",
      "--dynamic-port-range",
      "19371-19442",
      "--mint",
      (await generateKeyPairSigner()).address,
      "--account",
      payer.address,
      file,
    ],
    { cwd: dir, stdio: ["ignore", "ignore", "inherit"] },
  );
  const closed = new Promise<void>((resolve) => node.once("close", () => resolve()));
  const stop = () => {
    node.kill("SIGTERM");
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const bank = createSolanaRpc("http://127.0.0.1:19361");
  try {
    const ready = AbortSignal.timeout(90000);
    for (;;) {
      ready.throwIfAborted();
      assert(node.exitCode === null && node.signalCode === null, "Validator stopped during startup");
      try {
        if ((await bank.getSlot({ commitment: "finalized" }).send({ abortSignal: ready })) > 0n) break;
      } catch {}
      await delay(300);
    }
    assert.equal((await bank.getBalance(payer.address).send()).value, 100000000n);
    const genesisHash = await bank.getGenesisHash().send();
    const results = [];
    for (const version of (args.includes("--allow-v0-only") ? [0] : [0, 1]) as (0 | 1)[]) {
      const deadline = AbortSignal.timeout(210000);
      const data = Buffer.alloc(12);
      data.writeUInt32LE(2);
      data.writeBigUInt64LE(2000000n, 4);
      const ix = {
        programAddress: system,
        data,
        accounts: [
          { address: payer.address, role: AccountRole.WRITABLE_SIGNER },
          { address: beneficiary, role: AccountRole.WRITABLE },
        ],
      };
      let sends = 0,
        approvals = 0,
        offline = false;
      const expected = BigInt(version + 1) * 2000000n;
      // Drop the real reply and hide status until the original lifetime has passed.
      const rpc = new Proxy(bank, {
        get(target, prop) {
          if (prop === "getSignatureStatuses" && offline)
            return () => {
              throw new TypeError("validator history interrupted");
            };
          if (prop === "sendTransaction")
            return (wire: Base64EncodedWireTransaction) => ({
              send: async ({ abortSignal }: { abortSignal: AbortSignal }) => {
                sends++;
                await bank.sendTransaction(wire, { encoding: "base64", maxRetries: 0n, preflightCommitment: "confirmed" }).send({ abortSignal });
                offline = true;
                throw new TypeError("lost acknowledgement");
              },
            });
          return Reflect.get(target, prop);
        },
      });
      const options: TransactionCoordinatorOptions = {
        operation: { genesisHash, programAddress: system, scope: payer.address, subject: beneficiary, beneficiary, action: "transfer", nonce: BigInt(version) },
        authority: payer.address,
        store: createMemoryOperationStore(),
        rpc,
        policy: {
          version: 1,
          maxTransactions: 1,
          maxAttempts: 2,
          maxTotalFeeLamports: 10000n,
          maxTipLamports: 0n,
          maxRentLamports: 0n,
          maxPriorityFeeLamports: 0n,
        },
        request: { version, instructions: [ix], feePayer: payer.address },
        preparation: { marginBps: 1000 },
        submission: {
          delivery: { kind: "rpc" },
          abortSignal: deadline,
          rpcEvidence: { rpc, genesisHash, version, operations: { submit: true, read: true, confirm: true, simulate: true } },
        },
        verifyEffects: async (tx, abortSignal) =>
          (await bank.getBalance(beneficiary, { commitment: "confirmed", minContextSlot: tx.slot }).send({ abortSignal })).value === expected
            ? "verified"
            : "mismatch",
      };
      const run = await createLandingCoordinator(options);
      assert.equal(
        await run.execute(async () => {
          approvals++;
          return [payer];
        }),
        "pending",
      );
      assert(offline && sends === 1);
      const last = run.entry.state.preparation!.lastValidBlockHeight;
      while ((await bank.getBlockHeight({ commitment: "confirmed" }).send({ abortSignal: deadline })) <= last)
        await delay(500, undefined, { signal: deadline });
      offline = false;
      const recovered = await resumeLandingExecution(options, run.executionId);
      assert.equal(recovered.status, "completed");
      assert.equal(recovered.entry.state.signature, run.entry.state.signature);
      assert.equal(approvals, 1);
      assert.equal(sends, 1);
      assert.equal(recovered.budget.tipLamports, 0n);
      assert((recovered.budget.networkFeeLamports ?? 0n) > 0n);
      results.push({
        version,
        approvals,
        sends,
        networkFeeLamports: String(recovered.budget.networkFeeLamports),
        tipLamports: String(recovered.budget.tipLamports),
        afterExpiry: recovered.status,
      });
    }
    return { release, results };
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    stop();
    const force = setTimeout(() => node.kill("SIGKILL"), 10000);
    await closed;
    clearTimeout(force);
  }
}

try {
  const evidence = scenarios();
  console.log(JSON.stringify({ ...evidence, ...(args.includes("--validator") && { validator: await validator() }) }, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
