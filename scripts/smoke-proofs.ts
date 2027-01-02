/** Proof qualification on a disposable loopback ledger. Requires a built CLI. */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BN, BorshCoder, type Idl } from "@anchor-lang/core";
import {
  createSolanaRpc,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  getTransactionEncoder,
  isWritableRole,
  compileTransaction,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import { build } from "../dist/compiler/index.js";
import {
  CHECKPOINT_SPACE,
  PROOF_BUFFER_SPACE,
  proofInstructions,
  decodeCompleteProof,
  computeProofRoot,
  hashF1Leaf,
  verificationSpace,
  nextVerificationStep,
  nextProofUploadStep,
  planProofExecution,
  planHybridProofExecution,
  planCheckpointPublication,
  planSponsoredProofExecution,
  readProofTransaction,
  type TemporaryStep,
  type CheckpointAccount,
} from "@typehelm/cli/proofs";
import {
  buildTransactionMessage,
  inspectTransactionCapabilities,
  prepareTransaction,
  readTransaction,
  signPreparedTransaction,
  submitAndConfirmTransaction,
  type PreparedTransaction,
} from "@typehelm/cli/transactions";
import { standard } from "../test/proof-f1.ts";
import { loadReferences, comparePackets } from "./bench-execution-controlled.ts";

const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 1 && args[0] === "--allow-v0-only"), "Usage: pnpm smoke:proofs [--allow-v0-only]");
const root = fileURLToPath(new URL("../", import.meta.url));
const rpc = createSolanaRpc("http://127.0.0.1:19061");
const validator = "solana-test-validator";

const release = execFileSync(validator, ["--version"], { encoding: "utf8" }).trim();
function report(value: object) {
  console.log(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

async function qualify(out: string) {
  const references = process.env.TYPEHELM_COMPARE_ARCHIVES === "1" ? await loadReferences(out) : null;
  const programAddress = (await generateKeyPairSigner()).address;
  function compile(name: string) {
    return build(path.join(root, "test/fixtures", name + ".ts"), path.join(out, name), programAddress);
  }
  const compiled = compile("proof-temporary");
  const sizes = [compile("proof-f1"), compile("proof-f2"), compiled].map((p) => statSync(p.soPath).size);
  report({
    release,
    binaryBytes: { f1: sizes[0], evidence: sizes[1], sessionsAndCache: sizes[2] },
    deltas: [sizes[1] - sizes[0], sizes[2] - sizes[1]],
    peakStackBytes: null,
    peakHeapBytes: null,
  });
  const coder = new BorshCoder(compiled.idl as unknown as Idl);
  function seed(pubkey: Address, owner: string, bytes: Buffer) {
    const file = path.join(out, pubkey + ".json");
    const account = { lamports: 100_000_000, data: [bytes.toString("base64"), "base64"], owner, executable: false, rentEpoch: 0, space: bytes.length };
    writeFileSync(file, JSON.stringify({ pubkey, account }));
    return ["--account", pubkey, file];
  }

  const accounts: string[] = [];
  const base = decodeCompleteProof(standard);
  const keys = getAddressEncoder();
  const pda = async (label: string, address: Address) => (await getProgramDerivedAddress({ programAddress, seeds: [label, keys.encode(address)] }))[0];
  const tags = { treeId: new Uint8Array(32).fill(7), marketId: 1n, checkpointSequence: 2n, policyVersion: 3 };
  const system = "11111111111111111111111111111111";
  async function fund() {
    const signer = await generateKeyPairSigner();
    accounts.push(...seed(signer.address, system, Buffer.alloc(0)));
    return signer;
  }
  async function vector(depth = 23, length = 32, owner = undefined as KeyPairSigner | undefined, neighbor?: Uint8Array) {
    const signer = owner ?? (await fund());
    const authority = signer.address;
    const record = await pda("f1", authority);
    const address = await pda("market-evidence", record);
    const metadata = length === 32 ? base.metadata : new Uint8Array(length).fill(109);
    const siblings = Array.from({ length: depth }, (_, i) => (i === 0 && neighbor ? neighbor : base.siblings[i % base.siblings.length]));
    const proof = { ...base, metadata, siblings };
    const rootHash = computeProofRoot(hashF1Leaf(authority, proof), siblings);
    const { network, market, checkpoint } = base;
    const common = { ...tags, network, root: rootHash };
    const expected = { ...common, programAddress, recordAddress: address };
    const snapshot = {
      ...common,
      market,
      checkpoint,
      address,
      domain: "market-evidence" as const,
      owner: programAddress,
      treeVersion: 1 as const,
      depth,
      status: "finalized" as const,
      validFromSlot: 0n,
      validUntilSlot: 100000n,
    };
    const context = { expected, records: [snapshot], slot: 0n };
    const claim = { authority, programAddress, verifier: "evidence" as const, context, claimed: false, proof, profile: "utf8" as const };
    const put = async (name: string, id: Address, fields: Record<string, unknown>) =>
      accounts.push(...seed(id, programAddress, await coder.accounts.encode(name, fields)));
    await put("ClaimRecord", record, {
      authority: { toBuffer: () => Buffer.from(keys.encode(authority)) },
      network: [...network],
      market: [...market],
      checkpoint: [...checkpoint],
      root: [...rootHash],
      depth,
      tree_version: 1,
      claimed: false,
    });
    await put("MarketEvidence", address, {
      market_id: new BN(1),
      checkpoint_sequence: new BN(2),
      policy_version: tags.policyVersion,
      tree_id: [...tags.treeId],
      root: [...rootHash],
      profile: 0,
      status: 1,
      valid_from_slot: new BN(0),
      valid_until_slot: new BN(100000),
    });
    return { claim, signer, record };
  }
  type Vector = Awaited<ReturnType<typeof vector>>;
  async function workload(boundaryMetadata: number) {
    const first = await fund(),
      second = await fund();
    const a = await vector(23, 32, first, hashF1Leaf(second.address, base)),
      b = await vector(23, 32, second, hashF1Leaf(first.address, base));
    assert.deepEqual(a.claim.context.expected.root, b.claim.context.expected.root);
    return {
      a,
      b,
      sponsor: await fund(),
      f1: await vector(),
      f2: await vector(),
      sponsored: await vector(),
      small: await vector(1),
      boundary: await vector(23, boundaryMetadata),
      overflow: await vector(23, boundaryMetadata + 1),
      temporary: await vector(64, 4096),
      incremental: await vector(64, 4096),
      race: await vector(),
    };
  }
  // 23 siblings, three accounts and one signer in preparation mode.
  const workloads = [await workload(181), await workload(3075)];
  const child = spawn(
    validator,
    [
      "--quiet",
      "--ledger",
      path.join(out, "ledger"),
      "--bind-address",
      "127.0.0.1",
      "--rpc-port",
      "19061",
      "--faucet-port",
      "20061",
      "--gossip-port",
      "19070",
      "--dynamic-port-range",
      "19071-19130",
      "--mint",
      (await generateKeyPairSigner()).address,
      "--bpf-program",
      programAddress,
      compiled.soPath,
      ...accounts,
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

    assert((await rpc.getAccountInfo(programAddress, { encoding: "base64" }).send()).value?.executable);
    const config = (version: 0 | 1) => ({
      version,
      expectedGenesisHash,
      rpcEvidence: { rpc, genesisHash: expectedGenesisHash, version, operations: { submit: true, confirm: true } },
    });
    const probeLifetime = (await rpc.getLatestBlockhash({ commitment: "confirmed" }).send()).value;
    const capabilities = await Promise.all(
      ([0, 1] as const).map(async (version) => {
        const { claim, signer } = workloads[version].small;
        const { instructions } = await proofInstructions(claim);
        const probe = buildTransactionMessage(
          {
            feePayer: signer.address,
            instructions: [instructions.F2!],
            computeUnitLimit: 400000,
            ...(version === 0 ? { version } : { version, loadedAccountsDataSizeLimit: 8000000 }),
          },
          probeLifetime,
        );
        return inspectTransactionCapabilities(rpc, { ...config(version), simulationProbe: getBase64EncodedWireTransaction(compileTransaction(probe)) });
      }),
    );
    async function exercise(version: 0 | 1) {
      const w = workloads[version];
      const slot = await rpc.getSlot({ commitment: "confirmed" }).send();
      const client = config(version);
      const request = (v: Vector, sponsored = false) => ({
        version,
        expectedGenesisHash,
        feePayer: sponsored ? w.sponsor.address : v.signer.address,
        localSigners: [v.signer.address, ...(sponsored ? [w.sponsor.address] : [])],
        claim: { ...v.claim, context: { ...v.claim.context, slot } },
        v0: { capabilities: capabilities[0], computeUnitLimit: 800000 },
        v1: { capabilities: capabilities[1], computeUnitLimit: 800000, loadedAccountsDataSizeLimit: 8000000 },
      });
      const balance = async (address: Address) => (await rpc.getBalance(address, { commitment: "confirmed" }).send()).value;
      async function account(address: Address) {
        const { context, value } = await rpc.getAccountInfo(address, { encoding: "base64", commitment: "confirmed" }).send();
        assert(value && value.owner === programAddress && !value.executable);
        return { address, programAddress, slot: context.slot, executable: false, data: Buffer.from(value.data[0], "base64"), lamports: value.lamports };
      }
      async function checkClaim(v: Vector, expected: boolean) {
        const record = coder.accounts.decode("ClaimRecord", (await account(v.record)).data);
        assert.equal(record.claimed, expected);
      }
      async function funding(space: number) {
        const rentLamports = await rpc.getMinimumBalanceForRentExemption(BigInt(space)).send();
        return { programAddress, rentLamports, maxRentLamports: rentLamports, nonce: 1n, expiresAtSlot: 90000n, maxTransactions: 40 };
      }
      async function prepare(v: Vector, step: TemporaryStep, approved?: PreparedTransaction) {
        assert(step.preparation);
        const plan = approved ?? (await prepareTransaction(rpc, step.request, step.preparation));
        const signers = plan.feePayer === w.sponsor.address ? [w.sponsor, v.signer] : [v.signer];
        const signed = await signPreparedTransaction(plan, signers);
        const wireBytes = getTransactionEncoder().encode(signed).length;
        assert.equal(wireBytes, step.size.wireBytes);
        const writable = new Set([plan.feePayer]);
        for (const ix of step.request.instructions) for (const m of ix.accounts ?? []) if (isWritableRole(m.role)) writable.add(m.address);
        const simulation = await rpc
          .simulateTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", commitment: "confirmed", sigVerify: true })
          .send();
        assert.equal(simulation.value.err, null);
        const loaded = simulation.value.loadedAccountsDataSize ?? null;
        assert(simulation.value.unitsConsumed);
        return { v, plan, signed, wireBytes, loaded, writable, simulatedCU: Number(simulation.value.unitsConsumed) };
      }
      async function send(name: string, item: Awaited<ReturnType<typeof prepare>>, cache?: CheckpointAccount, finish = false) {
        const { plan, signed, wireBytes, writable, loaded } = item;
        const receipt = await submitAndConfirmTransaction(plan, signed, client);
        const abortSignal = AbortSignal.timeout(15000);
        for (;;) {
          const tx = await readTransaction(rpc, receipt.signature, { expectedGenesisHash, maxSupportedTransactionVersion: version, abortSignal });
          if (!tx) {
            await delay(200);
            continue;
          }
          assert.equal(tx.version, version);
          assert.equal(tx.err, null);
          assert(tx.meta && tx.meta.computeUnitsConsumed);
          assert.equal(tx.meta.fee, plan.transactionFeeLamports);
          assert.deepEqual(getTransactionEncoder().encode(tx), getTransactionEncoder().encode(signed));
          // The genesis evidence stays fixed throughout this disposable ledger.
          // The checkpoint was observed before either claim and stays read-only.
          const index = tx.instructions.findIndex((ix) => ix.programAddress === programAddress);
          assert(index >= 0);
          const options = { expectedGenesisHash, maxSupportedTransactionVersion: version, abortSignal, programAddress, verifier: "evidence" as const };
          const history = await readProofTransaction(rpc, receipt.signature, options);
          assert.equal(history?.status, "succeeded");
          assert.equal(history.version, version);
          const session = name.startsWith("temporary-") || name.startsWith("incremental-");

          if (name === "publish" || (session && !finish)) {
            assert.equal(history.claims.length, 0);
          } else {
            assert.equal(history.claims.length, 1);
            const [claim] = history.claims;
            assert.equal(claim.instructionIndex, index);
            assert.equal(claim.record, item.v.record);
            assert.equal(claim.authority, item.v.signer.address);
            assert.equal(claim.sponsor, plan.feePayer === claim.authority ? null : plan.feePayer);
            assert.equal(claim.route, session ? name.split("-")[0] : cache ? "checkpoint" : "direct");
            assert.equal(claim.reconstruction, name === "F1" ? "decoded" : "unresolved");
            if (!session) {
              if (!cache) assert.equal(claim.format, name === "F1" ? "F1" : "F2");
              const verified = await readProofTransaction(rpc, receipt.signature, {
                ...options,
                archives: [
                  {
                    genesisHash: expectedGenesisHash,
                    signature: receipt.signature,
                    instructionIndex: index,
                    context: { ...item.v.claim.context, slot: tx.slot },
                    profile: item.v.claim.profile,
                    checkpoint: cache ? { ...cache, slot: tx.slot } : undefined,
                  },
                ],
              });
              assert.equal(verified?.claims[0]?.reconstruction, "verified");
            }
          }
          const stats = {
            version,
            name,
            wireBytes,
            remaining: plan.size.remainingBytes,
            cu: Number(tx.meta.computeUnitsConsumed),
            fee: Number(tx.meta.fee),
            writable: writable.size,
            loaded,
            slot: receipt.slot,
            signers: plan.signerAddresses.length,
          };
          report(stats);
          return stats;
        }
      }
      async function direct(v: Vector, format: "F1" | "F2", sponsored = false) {
        const result = await planProofExecution({ ...request(v, sponsored), format });
        assert(
          result.selected,
          "Direct route unavailable on v" + version + ": " + JSON.stringify(result.candidates, (_, n) => (typeof n === "bigint" ? String(n) : n)),
        );
        return result.selected;
      }
      const compact = await direct(w.f2, "F2");
      const bad = structuredClone(compact.request);
      const payload = bad.instructions[0].data!;
      Reflect.set(payload, payload.length - 1, payload[payload.length - 1] ^ 1);
      const lifetime = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
      const malformed = compileTransaction(buildTransactionMessage(bad, lifetime.value));
      const rejection = await rpc
        .simulateTransaction(getBase64EncodedWireTransaction(malformed), { encoding: "base64", commitment: "confirmed", sigVerify: false })
        .send();
      assert(rejection.value.err && rejection.value.unitsConsumed && rejection.value.logs?.some((l) => l.startsWith("Program " + programAddress + " failed")));
      report({ version, name: "invalid-path", rejectedCU: rejection.value.unitsConsumed, loaded: rejection.value.loadedAccountsDataSize ?? null });
      await checkClaim(w.f2, false);
      const boundary = await direct(w.boundary, "F2");
      assert.equal(boundary.size.remainingBytes, 0);
      const overflow = await planProofExecution({ ...request(w.overflow), format: "F2" });
      assert.equal(overflow.status, "blocked");
      assert.equal(overflow.candidates[0].size?.remainingBytes, -1);
      const sponsoredRequest = request(w.sponsored, true);
      const sponsorBudget = 10_000n;
      const sponsored = await planSponsoredProofExecution(
        {
          ...sponsoredRequest,
          format: "F2",
          v0: { ...sponsoredRequest.v0, baseFeeLamports: sponsorBudget },
          v1: { ...sponsoredRequest.v1, baseFeeLamports: sponsorBudget },
        },
        {
          sponsor: w.sponsor.address,
          authority: w.sponsored.signer.address,
          programAddress,
          expectedGenesisHash,
          maxPriorityFeeLamports: 0n,
          maxTotalFeeLamports: sponsorBudget,
          maxTransactions: 1,
        },
      );
      assert(sponsored.status === "planned" && sponsored.selected.route === "direct");
      for (const [label, v, step] of [
        ["F1", w.f1, await direct(w.f1, "F1")],
        ["F2", w.f2, compact],
        ["sponsored-F2", w.sponsored, sponsored.selected.plan],
        ["depth-1", w.small, await direct(w.small, "F2")],
        ["full-packet", w.boundary, boundary],
      ] as const) {
        const candidate = await prepare(v, step, label === "sponsored-F2" ? await sponsored.prepareNext(rpc) : undefined);
        if (references && (label === "F1" || label === "sponsored-F2" || label === "F2")) {
          const signers = label === "sponsored-F2" ? [v.signer, w.sponsor] : [v.signer];
          const [, recordBump] = await getProgramDerivedAddress({ programAddress, seeds: ["f1", keys.encode(v.signer.address)] });
          const [, evidenceBump] = await getProgramDerivedAddress({ programAddress, seeds: ["market-evidence", keys.encode(v.record)] });
          const samples = await comparePackets(references, rpc, step, candidate, signers);
          report({ controlled: label, version, recordBump, evidenceBump, ...samples });
        }
        await send(label, candidate);
        await checkClaim(v, true);
      }

      const rent = await funding(CHECKPOINT_SPACE);
      const publication = (await planCheckpointPublication(request(w.a, true), rent)).selected;
      assert(publication);
      const published = await send("publish", await prepare(w.a, publication));
      await checkClaim(w.a, false);
      const checkpoint = await account(publication.cache);
      assert.equal(checkpoint.lamports, rent.rentLamports);
      async function cached(v: Vector) {
        const { selected } = await planHybridProofExecution(request(v), { checkpoint });
        assert(selected?.route === "checkpoint");
        return prepare(v, selected.plan);
      }
      const hits = await Promise.all([cached(w.a), cached(w.b)]);
      // Use the same authority, record, proof and payer in each comparison.
      // Different PDAs can change compute consumption even with identical path lengths.
      const paired = await Promise.all(
        [w.a, w.b].map(async (v, i) => {
          const f1 = await prepare(v, await direct(v, "F1"));
          const f2 = await prepare(v, await direct(v, "F2"));
          const hit = hits[i];
          assert.equal(f1.wireBytes - f2.wireBytes, 76);
          assert.equal(f2.wireBytes - hit.wireBytes, 435);
          return { f1: f1.simulatedCU, f2: f2.simulatedCU, cached: hit.simulatedCU };
        }),
      );
      const saving = paired.reduce((sum, x) => sum + x.f2 - x.cached, 0) / paired.length;
      report({
        version,
        name: "matched-simulations",
        paired,
        meanCUSaved: saving,
        claimsToRecoverPublicationCU: saving > 0 ? Math.ceil(published.cu / saving) : null,
        claimsToRecoverPublicationBytes: Math.ceil(published.wireBytes / 435),
      });
      assert(!hits.some((h) => h.writable.has(publication.cache)));
      assert(![...hits[0].writable].some((k) => hits[1].writable.has(k)));
      const claims = await Promise.all(hits.map((h, i) => send("cached-" + i, h, checkpoint)));
      await checkClaim(w.a, true);
      await checkClaim(w.b, true);
      report({
        version,
        name: "shared-cache",
        rent: checkpoint.lamports,
        claims: claims.length,
        sameSlot: claims[0].slot === claims[1].slot,
        sharedWritable: 0,
      });

      // Both packets must simulate successfully against the unclaimed record before either is sent.
      const contenders = await Promise.all([false, true].map(async (s) => prepare(w.race, await direct(w.race, "F2", s))));
      const outcomes = await Promise.allSettled(contenders.map((h) => send("same-record", h)));
      assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 1);
      const failed = outcomes.find((o) => o.status === "rejected");
      assert(failed?.status === "rejected");
      assert(["SUBMISSION_REJECTED", "TRANSACTION_FAILED"].includes(failed.reason.code), String(failed.reason));
      await checkClaim(w.race, true);
      report({ version, name: "competing-claims", confirmed: 1, rejected: 1, reason: failed.reason.code });

      for (const route of ["temporary", "incremental"] as const) {
        const v = w[route];
        const options = await funding(route === "temporary" ? PROOF_BUFFER_SPACE : verificationSpace(4096));
        const { selected } = await planHybridProofExecution(
          request(v),
          route === "temporary" ? { temporary: options } : { incremental: { ...options, maxSiblingsPerStep: 16 } },
        );
        assert(selected?.route === route);
        const session = selected.plan;
        const address = selected.route === "temporary" ? selected.plan.buffer : selected.plan.progress;
        const before = await balance(v.signer.address);
        const steps = [session.open, ...session.writes, ...(selected.route === "incremental" ? selected.plan.advances : []), session.finish];
        let totalFee = 0,
          totalCU = 0,
          bytes = 0;
        for (const [i, step] of steps.entries()) {
          let next = step;
          if (i > 0) {
            const state = await account(address);
            assert.equal(state.lamports, options.rentLamports);
            next =
              selected.route === "temporary" ? nextProofUploadStep(selected.plan, state, state.slot) : nextVerificationStep(selected.plan, state, state.slot);
            assert.equal(next.request, step.request);
          }
          const stats = await send(route + "-" + i, await prepare(v, next), undefined, step === session.finish);
          totalFee += stats.fee;
          totalCU += stats.cu;
          bytes += stats.wireBytes;
          await checkClaim(v, step === session.finish);
        }
        assert.equal(selected.totalWireBytes, bytes);
        assert.equal((await rpc.getAccountInfo(address, { encoding: "base64", commitment: "confirmed" }).send()).value, null);
        assert.equal(before - (await balance(v.signer.address)), BigInt(totalFee));
        report({ version, name: route, transactions: steps.length, totalFee, totalCU, bytes, rentRefunded: options.rentLamports });
      }
    }
    await exercise(0);
    if (capabilities[1].cluster === "supported") await exercise(1);
    else {
      assert(args.includes("--allow-v0-only") && capabilities[1].cluster === "unsupported", "Validator with active v1 required");
      report({ skipped: "v1 inactive" });
    }
    report({ passed: true, release });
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
const out = mkdtempSync(path.join(root, "target", "smoke-proofs-"));
try {
  await qualify(out);
} finally {
  rmSync(out, { recursive: true, force: true });
}
