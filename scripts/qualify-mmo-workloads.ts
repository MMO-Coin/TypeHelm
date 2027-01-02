import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createTransactionMessage,
  createKeyPairSignerFromPrivateKeyBytes,
  lamports,
  setTransactionMessageComputeUnitLimit,
  getBase64Encoder,
  getTransactionDecoder,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";
import type { LiteSVM, FailedTransactionMetadata } from "litesvm";
import type { TestProgram } from "@typehelm/cli/testing";
import {
  bindLookupRoute,
  reviewLookupRoute,
  type LookupRouteReview,
  type LookupRouteRpc,
  createMemoryOperationStore,
  createTransactionCoordinator,
  resumeTransactionExecution,
} from "@typehelm/cli/execution";
import { fixtureIntent, newFixtureRequest, type FixtureContext } from "./mmo-record.ts";
import { openSqliteKeeperStore } from "@typehelm/cli/execution/node";
import { estimateTransactionSize, decodeTransaction, withInstructionPolicy } from "@typehelm/cli/transactions";
import { sdkRoot } from "./mmo-public.ts";
import { createMmoAdapter, type ShadowJob } from "./mmo-adapter.ts";
import { pattern, selected, checkMatrix } from "./mmo-workloads.ts";
import { candidateVersion, replay, pins } from "./qualify-mmo.ts";
import { privateInputs, withShadowBuilds } from "./qualify-mmo-execution.ts";

const genesisHash = "11111111111111111111111111111111";
const reply = (value: unknown) => ({ send: async () => value });
let storage: ReturnType<typeof openWorkload> | undefined;

async function openWorkload() {
  const directory = mkdtempSync(join(tmpdir(), "mmo-workload-"));
  const db = new DatabaseSync(join(directory, "intents.sqlite"));
  const store = await openSqliteKeeperStore(join(directory, "workload.sqlite"), { create: true });
  process.once("exit", () => {
    store.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { db, store };
}

// Disposable LiteSVM actors only. Account order affects wallet discovery,
// PDA compute cost and the fee bid. Both compilers must see the same actors.
let actor = 0;
export function fixtureActors(t: TestProgram, vm: LiteSVM) {
  const next = () =>
    createKeyPairSignerFromPrivateKeyBytes(
      createHash("sha256")
        .update(JSON.stringify(["offline-mmo-fixture", t.programId, basename(process.argv[1]), actor++]))
        .digest(),
    );
  const { mint, tokenAccount } = t;
  t.wallet = async (sol = 10) => {
    const signer = await next();
    vm.airdrop(signer.address, lamports(BigInt(Math.round(sol * 1e9))));
    return signer;
  };
  t.mint = async (opts) => mint({ ...opts, address: opts.address ?? (await next()).address });
  t.tokenAccount = async (opts) => tokenAccount({ ...opts, address: opts.address ?? (await next()).address });
}

function alignActors(cwd: string) {
  const file = join(cwd, "integration/market.mjs");
  const source = readFileSync(file, "utf8");
  const marker = "const t = programHarness(vm, idl.address, bind(idl))";
  assert.equal(source.split(marker).length, 2, "Review offline actor factory");
  writeFileSync(file, "import {fixtureActors} from " + JSON.stringify(import.meta.url) + "\n" + source.replace(marker, marker + "\n  fixtureActors(t,vm)"));
}

// Loaded only inside an isolated application worker. The bank remains the source of
// simulation, signed execution and history. Feature discovery is local to the test.
type ApprovedRoute = { tables: Address[]; original: number; bytes: number };
export async function startFixture(
  context: FixtureContext,
  vm: LiteSVM,
  payer: KeyPairSigner,
  ixs: Instruction[],
  action: string,
  expectFailure = false,
  route?: ApprovedRoute,
) {
  const request = newFixtureRequest();
  const { db, store } = await (storage ??= openWorkload());
  const saved = await fixtureIntent(db, genesisHash, context, ixs, action, request);
  return execute(saved, store, vm, payer, ixs, action, expectFailure, route);
}

async function execute(
  { binding: operation, reopen }: Awaited<ReturnType<typeof fixtureIntent>>,
  store: Awaited<ReturnType<typeof openSqliteKeeperStore>>,
  vm: LiteSVM,
  payer: KeyPairSigner,
  ixs: Instruction[],
  action: string,
  expectFailure: boolean,
  route?: ApprovedRoute,
) {
  const { svmConnection } = await import("@typehelm/cli/testing");
  const version = Number(process.env.MMO_WORKLOAD_VERSION);
  assert.ok(version === 0 || version === 1);
  const signers = new Map([[payer.address, payer]]);
  const instructions: Instruction[] = ixs.map(({ programAddress, data, accounts }) => ({
    programAddress,
    data,
    accounts: accounts?.map((account) => {
      const { address, role } = account;
      if (role >= 2 && "signer" in account) signers.set(address, account.signer as KeyPairSigner);
      return { address, role };
    }),
  }));
  // A trailing v0 budget instruction would clear the treasury's return data.
  if (version === 0 && action === "vest")
    instructions.unshift(...setTransactionMessageComputeUnitLimit(1400000, createTransactionMessage({ version: 0 })).instructions);
  const isolated = action === "refresh-venues";
  const request = { instructions, feePayer: payer.address, version } as const;
  const fee = 5000n * BigInt(signers.size);
  let failure: FailedTransactionMetadata | undefined;
  const bank = new Proxy(vm, {
    get(target, key) {
      if (key === "simulateTransaction")
        return (tx: Transaction) => {
          const result = target.simulateTransaction(tx);
          if ("err" in result) failure = result;
          return result;
        };
      return Reflect.get(target, key);
    },
  });
  const { rpc: local, transactions } = svmConnection(bank);
  let reviewed: LookupRouteReview | undefined;
  const slot = route ? vm.getClock().slot : 0n;
  let checks = 0,
    sends = 0,
    approvals = 0,
    bytes = 0;
  let interrupted = false;
  let packet: Transaction | undefined;
  let verify: () => void = () => {
    throw Error("No signed simulation");
  };
  const rpc = {
    getGenesisHash: () => reply(genesisHash),
    getBlockHeight: () => reply(0n),
    getAccountInfo: () =>
      reply({ context: { slot: 0n }, value: { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] } }),
    getMultipleAccounts: local.getMultipleAccounts,
    getLatestBlockhash: () => ({ send: async () => ({ context: { slot }, value: (await local.getLatestBlockhash().send()).value }) }),
    getSignatureStatuses: (ids: Parameters<typeof local.getSignatureStatuses>[0]) => ({
      send: async () => {
        const response = await local.getSignatureStatuses(ids).send();
        return { context: { slot }, value: response.value.map((row) => row && { ...row, slot }) };
      },
    }),
    simulateTransaction: (wire: Base64EncodedWireTransaction) => ({
      send: async () => {
        if (isolated) assert.equal(decodeTransaction(wire).instructions.length, 1);
        const { value } = await local.simulateTransaction(wire, { encoding: "base64", sigVerify: false }).send();
        return { context: { slot }, value: { ...value, fee, loadedAccountsDataSize: 2000000 } };
      },
    }),
    sendTransaction: (wire: Base64EncodedWireTransaction) => ({
      send: async () => {
        assert.ok(!expectFailure && ++sends === 1);
        const decoded = decodeTransaction(wire, reviewed?.loadedAddresses);
        assert.equal(decoded.version, version);
        if (isolated) {
          assert.equal(decoded.instructions.length, 1);
          assert.equal(decoded.instructions[0].programAddress, instructions[0].programAddress);
        }
        assert.equal(decoded.feePayer, payer.address);
        assert.deepEqual(new Set(decoded.signerAddresses), new Set(signers.keys()));
        const raw = getBase64Encoder().encode(wire);
        bytes = raw.length;
        packet = getTransactionDecoder().decode(raw);
        const preview = vm.simulateTransaction(packet);
        if (!("postAccounts" in preview)) throw Error("Signed simulation failed");
        const expected = preview.postAccounts();
        assert.ok(expected.some((a) => a.address === payer.address));
        const total = () =>
          decoded.accountKeys.reduce((sum, address) => {
            const a = vm.getAccount(address);
            return sum + (a.exists ? a.lamports : 0n);
          }, 0n);
        const before = total();
        verify = () => {
          assert.equal(before - total(), fee, "Unexpected net lamport change");
          for (const a of expected) {
            const actual = vm.getAccount(a.address);
            if (!actual.exists) assert.equal(a.lamports, 0n);
            else {
              assert.equal(actual.lamports, a.lamports);
              assert.equal(actual.programAddress, a.programAddress);
              assert.equal(actual.executable, a.executable);
              assert.deepEqual(actual.data, a.data);
            }
          }
          checks++;
        };
        return local.sendTransaction(wire, { encoding: "base64" }).send();
      },
    }),
    getTransaction: (id: Parameters<typeof local.getTransaction>[0]) => ({
      send: async () => {
        const tx = await local.getTransaction(id, { encoding: "base64", maxSupportedTransactionVersion: 1 }).send();
        return tx && { ...tx, slot, meta: { ...tx.meta, fee } };
      },
    }),
  } as unknown as ShadowJob["rpc"];
  const bound = route
    ? await bindLookupRoute(
        rpc as unknown as LookupRouteRpc,
        withInstructionPolicy({ ...request, version: 0 as const }, { kind: "fixed-layout" }),
        route.tables,
        { expectedGenesisHash: genesisHash },
      )
    : undefined;
  if (route) {
    assert.equal(version, 0);
    assert.equal(action, "route");
    assert.equal(estimateTransactionSize({ ...request, version: 0 }).wireBytes, route.original);
    assert.equal(estimateTransactionSize(bound!).wireBytes, route.bytes);
  }
  const job: ShadowJob = {
    operation,
    rpc,
    authority: payer.address,
    request: bound ?? (isolated ? withInstructionPolicy(request, { kind: "isolated" }) : request),
    policy: { version: 1, maxTotalFeeLamports: fee, maxPriorityFeeLamports: 0n, maxTipLamports: 0n, maxRentLamports: 0n, maxAttempts: 1, maxTransactions: 1 },
    verifyEffects: async () => {
      if ((route || action === "rebate") && !interrupted) {
        interrupted = true;
        return "unknown";
      }
      verify();
      return "verified";
    },
    approve: async (review) => {
      assert.ok(!expectFailure && ++approvals === 1);
      assert.equal(review.transaction.feePayer, payer.address);
      if (route) {
        reviewed = reviewLookupRoute(review.transaction);
        assert.ok(reviewed?.bound && reviewed.lookupBytes > 0);
        assert.deepEqual(reviewed.tables, route.tables);
        assert.equal(review.transaction.size.wireBytes, route.bytes);
      }
      return [...signers.values()];
    },
    submission: {
      delivery: { kind: "rpc" },
      rpcEvidence: { rpc, version, genesisHash, operations: { submit: true, read: true, confirm: true, simulate: true } },
      delayMs: 1,
    },
  };
  const adapter = createMmoAdapter(store, "workload");
  try {
    // Negative simulations must not claim an actual payout or authorize a send.
    if (expectFailure) {
      const preview = createMemoryOperationStore();
      try {
        await (await createTransactionCoordinator({ ...job, store: preview })).prepareExecution();
        throw Error("Expected MMO simulation rejection");
      } finally {
        preview.close();
      }
    }
    const status = await adapter.perform(job);
    if (interrupted) {
      assert.equal(status, "pending");
      const restored = await reopen();
      const owner = await adapter.reserve(restored);
      assert.ok(owner);
      try {
        const previous = owner.existing;
        assert.ok(previous);
        const resumed = await resumeTransactionExecution({ ...job, operation: restored, store: owner.store }, previous.executionId);
        assert.equal(
          await resumed.execute(async () => {
            throw Error("Duplicate approval");
          }),
          "completed",
        );
      } finally {
        owner.release();
      }
    } else assert.equal(status, "completed");
  } catch (e) {
    if ((!expectFailure && action !== "route") || !failure || (e as { code?: string }).code !== "SIMULATION_FAILED") {
      if (process.env.TYPEHELM_MMO_DEBUG === "1") console.error("Dispatch failed", action, (e as { code?: string }).code, (e as Error).message);
      throw e;
    }
    assert.equal(sends + approvals + transactions.length, 0);
    appendFileSync(".scratch/events" + version, JSON.stringify({ version, action, outcome: "rejected" }) + "\n");
    return { result: failure };
  }
  assert.ok(!expectFailure && checks > 0 && sends === 1 && approvals === 1 && transactions.length === 1 && packet);
  if (route) {
    assert.ok(interrupted && reviewed && bytes === route.bytes && bytes <= 1232 && route.original > 1232);
    appendFileSync(
      ".scratch/alt-results",
      JSON.stringify({
        version,
        original: route.original,
        bytes,
        tables: reviewed.tables.length,
        lookupBytes: reviewed.lookupBytes,
        writable: reviewed.loadedAddresses.writable.length,
        readonly: reviewed.loadedAddresses.readonly.length,
        approvals,
        sends,
        recovered: true,
      }) + "\n",
    );
  } else appendFileSync(".scratch/events" + version, JSON.stringify({ version, action, outcome: "completed", interrupted }) + "\n");
  return { result: transactions[0].meta, tx: packet, bytes };
}

export function instrument(source: string) {
  function replace(marker: string, value: string) {
    assert.equal(source.split(marker).length, 2, "Review workload dispatch boundary");
    source = source.replace(marker, () => value);
  }
  const run = "async function run(name, args, accounts, failure, program = t)";
  replace(
    run,
    `const qualify=(...args)=>startFixture({programs:[t,x,l,v],state,slot:vm.getClock().slot,submissionIntents},...args)
  ` + run,
  );
  const send = "const result = await program.send(payer, program.ix(name, args, accounts))";
  replace(
    send,
    `const ix = program.ix(name,args,accounts)
 const action = name === 'swap' ? (args.buy ? 'buy' : 'sell') : name === 'buy' ? 'launch-buy' : name.replace(/[A-Z]/g,c=>'-'+c.toLowerCase())
 const result = ['swap','deposit','withdraw','claim','fund','allocate','refund','buy','vest','claimOpening','settleFees','rebate','sponsor'].includes(name)
   ? (await qualify(vm,payer,[ix],action,!!failure)).result : await program.send(payer,ix)`,
  );
  replace(
    "const result = vm.sendTransaction(tx)\n    vm.expireBlockhash()",
    `const result = executed ?? vm.sendTransaction(tx)
    if (!executed) vm.expireBlockhash()`,
  );
  replace("original }, failure = false, simulate = false)", "original, executed }, failure = false, simulate = false)");
  replace(
    "return submit(await signLocal([ix], keeper), false, true)",
    `
    const name = [t,x,v,l].find(p=>p.idl.address===ix.programAddress)?.idl.instructions.find(i=>i.discriminator.every((b,j)=>ix.data[j]===b))?.name
    const packet=await qualify(vm,keeper,[ix],name?.replaceAll('_','-') ?? 'keeper',false)
    return submit({...packet,executed:packet.result})`,
  );
  const atomic = "const signed = await signLocal(ixs, feePayer)";
  replace(
    atomic,
    `if (process.env.MMO_ALT_ROUTE==='1' && !failure && layout(ixs,feePayer).tables.length) {
      submissions.guard(ixs)
      checkSnapshot?.()
      const route=packetLayout(ixs,feePayer)
      const packet=await qualify(vm,feePayer,ixs,'route',false,route)
      return submit({...packet,original:route.original,tables:route.tables,executed:packet.result})
    }
    if (ixs.length>1 && !failure && !layout(ixs,feePayer).tables.length) {
      submissions.guard(ixs)
      checkSnapshot?.()
      const packet=await qualify(vm,feePayer,ixs,ixs.some(i=>i.programAddress===t.idl.address)?'route':'funding')
      return submit({...packet,executed:packet.result})
    }
    ` + atomic,
  );
  return "import {submissionIntents} from './submission.mjs'\nimport {startFixture} from " + JSON.stringify(import.meta.url) + "\n" + source;
}

export function runMatrix(c: string) {
  const { HOME, PATH } = process.env;
  const mapping = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", "integration/typehelm-operation.test.mjs", "integration/typehelm-migration.test.mjs"],
    {
      cwd: c,
      encoding: "utf8",
      timeout: 60000,
      env: { HOME, PATH, NO_DNA: "1", NO_COLOR: "1" },
    },
  );
  if (mapping.error) throw mapping.error;
  if (mapping.status !== 0 && process.env.TYPEHELM_MMO_DEBUG === "1") console.error(mapping.stdout, mapping.stderr);
  assert.equal(mapping.status, 0, "MMO economic binding or migration tests failed");
  assert(Number(mapping.stdout.match(/^# pass (\d+)$/m)?.[1]) >= 5, "Missing economic binding or migration coverage");
  assert.match(mapping.stdout, /^# skipped 0$/m);
  const path = join(c, "integration/market.mjs");
  writeFileSync(path, instrument(readFileSync(path, "utf8").replaceAll("\r\n", "\n")));
  // The v0 funding observer expects indexed instructions. Adapt only its
  // read view. It still deduplicates the original signed message bytes.
  const funding = join(c, "integration/funding.mjs");
  const source = readFileSync(funding, "utf8");
  const marker = "const msg = kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes)";
  assert.equal(source.split(marker).length, 2, "Review funding observer");
  writeFileSync(
    funding,
    source.replace(
      marker,
      `const wire = kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes)
    const msg = wire.version !== 1 ? wire : {
      staticAccounts: wire.staticAccounts,
      instructions: kit.decompileTransactionMessage(wire).instructions.map(ix=>({
        programAddressIndex: wire.staticAccounts.indexOf(ix.programAddress), data: ix.data,
        accountIndices: ix.accounts?.map(a=>wire.staticAccounts.indexOf(a.address))
      }))
    }`,
    ),
  );
  const rows = [0, 1].map((version) => {
    const result = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-concurrency=1",
        "--test-reporter=tap",
        "--test-name-pattern=" + pattern,
        ...["core", "launch", "vault", "match"].map((name) => "integration/" + name + ".test.mjs"),
      ],
      {
        cwd: c,
        encoding: "utf8",
        timeout: 300000,
        env: {
          HOME,
          PATH,
          TMPDIR: existsSync("/dev/shm") ? "/dev/shm" : tmpdir(),
          TYPEHELM_MMO_DEBUG: process.env.TYPEHELM_MMO_DEBUG,
          NO_DNA: "1",
          NO_COLOR: "1",
          MMO_WORKLOAD_VERSION: String(version),
        },
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0 && process.env.TYPEHELM_MMO_DEBUG === "1") console.error(result.stdout, result.stderr);
    assert.equal(result.status, 0, "MMO workload failure v" + version);
    const titles = selected(result.stdout);
    const events = readFileSync(join(c, ".scratch/events" + version), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    return { version, tests: titles.length, events };
  });
  const matrix = checkMatrix(rows);
  const alt = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", "--test-name-pattern=^ALT makes an oversized D4 packet fit", "integration/match.test.mjs"],
    {
      cwd: c,
      encoding: "utf8",
      timeout: 120000,
      env: { HOME, PATH, NO_DNA: "1", NO_COLOR: "1", MMO_WORKLOAD_VERSION: "0", MMO_ALT_ROUTE: "1", TYPEHELM_MMO_DEBUG: process.env.TYPEHELM_MMO_DEBUG },
    },
  );
  if (alt.error) throw alt.error;
  if (alt.status !== 0 && process.env.TYPEHELM_MMO_DEBUG === "1") console.error(alt.stdout, alt.stderr);
  assert.equal(alt.status, 0, "MMO ALT route failed");
  assert.match(alt.stdout, /^# pass 1$/m);
  const lookupRoute = JSON.parse(readFileSync(join(c, ".scratch/alt-results"), "utf8").trim());
  assert.equal(lookupRoute.tables, 1);
  assert.ok(lookupRoute.writable > 0 && lookupRoute.readonly > 0);
  return { matrix, lookupRoute };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const inputs = privateInputs(process.env);
  if (!inputs) throw Error("Both private MMO inputs are required");
  const baseline = realpathSync(inputs.baseline);
  const report = await withShadowBuilds(
    realpathSync(inputs.source),
    baseline,
    async ({ a, b, c, input, programs, layoutChanges }) => {
      for (const dir of [a, b, c]) alignActors(dir);
      const scratch = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
      const reference = replay(a, baseline, scratch),
        candidate = replay(b, sdkRoot, scratch);
      assert.ok(reference.tests.length >= 320, "Review reduced MMO suite coverage");
      assert.deepEqual(candidate, reference, "Offline workload or integer trace changed");
      const { rows, codeRange } = reference.traces["lite.mjs"];
      return {
        input,
        programs,
        layoutChanges,
        baseline: pins.baseline,
        candidate: candidateVersion,
        tests: reference.tests.length,
        ammVectors: rows + codeRange,
        expectedErrors: codeRange,
        traceDigest: createHash("sha256").update(JSON.stringify(reference.traces)).digest("hex"),
        ...runMatrix(c),
      };
    },
    true,
  );
  console.log(JSON.stringify(report, null, 2));
}
