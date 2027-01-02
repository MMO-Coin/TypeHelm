import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import {
  getSignatureFromTransaction,
  getTransactionEncoder,
  lamports,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Transaction,
  type Base64EncodedWireTransaction,
} from "@solana/kit";
import type { LiteSVM } from "litesvm";
import type { TestProgram } from "@typehelm/cli/testing";
import {
  bindBusinessOperation,
  createMemoryOperationStore,
  createTransactionCoordinator,
  type ProtectedRelay,
  type PermitStore,
  type RelayReceipt,
  type TransactionCoordinatorOptions,
} from "@typehelm/cli/execution";
import { openSqliteKeeperStore } from "@typehelm/cli/execution/node";
import { decodeTransaction } from "@typehelm/cli/transactions";
import { adaptVersion, build, layout, candidateVersion, pins, snapshot } from "./qualify-mmo.ts";
import { createMmoAdapter, type ShadowJob } from "./mmo-adapter.ts";
import { shadowInstructions, compareShadow, digest, type ShadowRow } from "./mmo-shadow.ts";
import { preparePublicApp, sdkRoot } from "./mmo-public.ts";

const genesisHash = "11111111111111111111111111111111";
const native = 1000000000n,
  tokens = 5000000000n,
  sponsorship = 50000n,
  fee = 5000n;
const reply = (value: unknown) => ({ send: async () => value });
// Run just the application's fixture constructor in a disposable copy. Refuse an unfamiliar setup boundary.
export function setupModule(source: string) {
  const boundary = "if (process.env.MMO_FEE === '1')";
  const head = source.slice(0, source.indexOf(boundary));
  if (
    !source.includes(boundary) ||
    head.split("async function setup(").length !== 2 ||
    head.split("const env = fixture(venue)").length !== 2 ||
    !head.trimEnd().endsWith("}") ||
    /\btest\s*\(/.test(head)
  )
    throw Error("Review private fixture boundary");
  return head
    .replace("async function setup(", "export async function setup(initialize, ")
    .replace("const env = fixture(venue)", "const env = initialize(fixture(venue))");
}

interface Actor {
  owner: KeyPairSigner;
  order: Address;
  wallet: Address;
  position: Address;
}
interface Market {
  t: TestProgram;
  x: TestProgram;
  vm: LiteSVM;
  market: Address;
  book: Address;
  escrow: Address;
  a: Actor;
  b: Actor;
  c: Actor;
  time: bigint;
  warp(time: bigint): void;
  place(actor: Actor, side: boolean, amount: bigint): Promise<void>;
  cross(name: string, args: object, accounts: object): Promise<unknown>;
  read(actor: Actor): Promise<{ funding: bigint; remaining: bigint; nonce: bigint; book: Address; owner: Address }>;
  perform(payer: KeyPairSigner, ix: Instruction): Promise<unknown>;
  expectRejection(ixs: Instruction[]): Promise<Parameters<TestProgram["errorCode"]>[0]>;
}

// Reuse only ephemeral fixture identities. No signing material goes to disk or to a report.
function actors() {
  const signers: KeyPairSigner[] = [],
    mints: Address[] = [],
    wallets: Address[] = [];
  function initialize(record: boolean) {
    let s = 0,
      m = 0,
      w = 0;
    return (env: Market) => {
      const { t, vm } = env;
      const { wallet, mint, tokenAccount } = t;
      t.wallet = async (sol = 10) => {
        if (record) {
          const signer = await wallet(sol);
          signers.push(signer);
          return signer;
        }
        const signer = signers[s++];
        assert.ok(signer, "Fixture added a signer");
        vm.airdrop(signer.address, lamports(BigInt(Math.round(sol * 1e9))));
        return signer;
      };
      t.mint = async (opts) => {
        if (record) {
          const value = await mint(opts);
          mints.push(value);
          return value;
        }
        assert.ok(mints[m]);
        return mint({ ...opts, address: mints[m++] });
      };
      t.tokenAccount = async (opts) => {
        if (record) {
          const value = await tokenAccount(opts);
          wallets.push(value);
          return value;
        }
        assert.ok(wallets[w]);
        return tokenAccount({ ...opts, address: wallets[w++] });
      };
      return env;
    };
  }
  return { initialize, signers };
}
function bankDigest(vm: LiteSVM, addresses: Address[]) {
  return digest(
    addresses.map((address) => {
      const a = vm.getAccount(address);
      if (!a.exists) throw Error("Missing observed account");
      return [address, a.programAddress, a.executable, a.lamports, Buffer.from(a.data).toString("hex")];
    }),
  );
}
function localTransport({ rpc }: TestProgram["connection"]) {
  const local = {
    getGenesisHash: () => reply(genesisHash),
    getBlockHeight: () => reply(0n),
    getLatestBlockhash: rpc.getLatestBlockhash,
    getSignatureStatuses: rpc.getSignatureStatuses,
    sendTransaction: rpc.sendTransaction,
    simulateTransaction: (wire: Base64EncodedWireTransaction) => ({
      send: async () => {
        const { context, value } = await rpc.simulateTransaction(wire, { encoding: "base64", sigVerify: false }).send();
        return { context, value: { ...value, fee } };
      },
    }),
    getTransaction: (signature: Parameters<typeof rpc.getTransaction>[0]) => ({
      send: async () => {
        const tx = await rpc.getTransaction(signature, { encoding: "base64", maxSupportedTransactionVersion: 0 }).send();
        return tx && { ...tx, meta: { ...tx.meta, fee } };
      },
    }),
  };
  return local as unknown as TransactionCoordinatorOptions["rpc"];
}

async function protectedHandoff(adapter: ReturnType<typeof createMmoAdapter>, job: ShadowJob, now: () => bigint) {
  let packet: Base64EncodedWireTransaction | null = null,
    reference = "",
    receipt: RelayReceipt | null = null;
  const store: PermitStore = {
    async save(ref, wire) {
      assert.ok(!reference);
      reference = ref.reference;
      packet = wire;
    },
    async take(ref) {
      if (ref.reference !== reference) return null;
      const bytes = packet;
      packet = null;
      return bytes;
    },
  };
  const relay: ProtectedRelay = {
    channel: "offline-bank",
    async send(query, wire, signal) {
      assert.ok(!receipt);
      const signature = await job.rpc.sendTransaction!(wire, { encoding: "base64" }).send({ abortSignal: signal });
      assert.ok(signature === query.signature);
      return (receipt = { ...query, status: "accepted", receiptId: "local" });
    },
    async lookup() {
      return receipt;
    },
  };
  const ref = await adapter.authorizeSplit(job, relay, { notBefore: now(), expiresAt: now() + 5n }, store, now);
  const result = await adapter.relay(job, relay, ref, { store, now });
  assert.ok(!packet && receipt && typeof result.relay === "object");
  return result.status;
}

async function trial(cwd: string, compiler: string, lane: "A" | "B" | "C", shared: ReturnType<typeof actors>) {
  process.chdir(cwd);
  if (lane === "A") process.env.TYPEHELM_ROOT = compiler;
  else delete process.env.TYPEHELM_ROOT;
  const path = (file: string) => join(cwd, "integration", file);
  const harness = path("shadow-setup.mjs");
  writeFileSync(harness, setupModule(readFileSync(path("match.test.mjs"), "utf8")), { flag: "wx" });
  const { setup } = await import(pathToFileURL(harness).href);
  const { refundIx } = await import(pathToFileURL(path("execution-recovery.mjs")).href);
  const env: Market = await setup(shared.initialize(lane === "A"), false, false);
  const { vm, t, x, a, b, c, book, escrow, market } = env;
  const payer = shared.signers[0];
  await env.place(a, true, native);
  await env.place(b, false, tokens);
  await env.cross("sponsor", { nonce: 1n, amount: sponsorship }, { book, order: a.order, owner: a.owner, payer: c.owner });
  const accounts = [
    market,
    book,
    escrow,
    a.order,
    b.order,
    a.wallet,
    b.wallet,
    a.owner.address,
    b.owner.address,
    c.owner.address,
    payer.address,
    a.position,
    b.position,
  ];
  const rpc = localTransport(t.connection);
  const store = lane === "C" ? await openSqliteKeeperStore(join(cwd, ".scratch", "shadow.sqlite"), { create: true }) : null;
  const adapter = store && createMmoAdapter(store, "shadow");
  const sent: Transaction[] = [],
    simulated: Transaction[] = [];
  const send = vm.sendTransaction,
    simulate = vm.simulateTransaction;
  vm.sendTransaction = (tx) => {
    sent.push(tx as Transaction);
    return send(tx);
  };
  vm.simulateTransaction = (tx) => {
    simulated.push(tx as Transaction);
    return simulate(tx);
  };
  const rows: ShadowRow[] = [];
  let computeLimits = 0;
  try {
    for (const action of ["preview-rebate", "refund-native", "refund-token", "rebate"] as const) {
      const reject = action === "preview-rebate",
        refund = action.startsWith("refund"),
        token = action === "refund-token";
      if (action === "refund-native") env.warp(env.time + 65n);
      const actor = token ? b : a;
      const order = await env.read(actor);
      const ix: Instruction = refund
        ? refundIx(env, actor.order, order)
        : x.ix("rebate", { nonce: order.nonce }, { order: a.order, recipient: a.owner.address, payer: c.owner.address });
      assert.ok(ix);
      assert.equal(order.book, book);
      assert.equal(order.owner, actor.owner.address);
      const operation = await bindBusinessOperation({
        genesisHash,
        programAddress: ix.programAddress,
        scope: order.book,
        subject: actor.order,
        action: refund ? "refund" : "rebate",
        nonce: order.nonce,
        beneficiary: order.owner,
      });
      const amount = refund ? order.remaining : order.funding;
      assert.ok(amount === (token ? tokens : refund ? native : sponsorship));
      const before = bankDigest(vm, accounts);
      const funds = () =>
        [
          t.balance(actor.owner.address),
          t.tokenBalance(actor.wallet),
          t.balance(c.owner.address),
          t.balance(payer.address),
          t.tokenBalance(escrow),
          t.balance(book),
          t.balance(a.order),
        ].map((value) => {
          assert.ok(value !== null, "Missing account");
          return value;
        });
      const start = funds();
      const effects = async () => {
        const [lamports, tokens, sponsorReturn, cost] = funds().map((v, i) => v - start[i]);
        return { lamports, tokens, refund: refund ? lamports + tokens : 0n, sponsorReturn, outstanding: (await env.read(a)).funding, fee: -cost };
      };
      const expected = {
        lamports: action === "refund-native" ? native : 0n,
        tokens: token ? tokens : 0n,
        refund: refund ? amount : 0n,
        sponsorReturn: action === "rebate" ? sponsorship : 0n,
        outstanding: action === "rebate" ? 0n : sponsorship,
        fee: reject ? 0n : fee,
      };
      const verify = async () => (digest(await effects()) === digest(expected) ? ("verified" as const) : ("mismatch" as const));
      const job: ShadowJob = {
        operation,
        authority: payer.address,
        request: { version: 0, feePayer: payer.address, instructions: [ix] },
        rpc,
        policy: {
          version: 1,
          maxTotalFeeLamports: fee,
          maxPriorityFeeLamports: 0n,
          maxRentLamports: 0n,
          maxTipLamports: 0n,
          maxAttempts: 1,
          maxTransactions: 1,
        },
        verifyEffects: verify,
        approve: async (review) => {
          assert.ok(!reject && review.beneficiary === operation.beneficiary && review.transaction.feePayer === payer.address);
          return [payer];
        },
        submission: {
          delivery: { kind: "rpc" },
          rpcEvidence: { rpc, version: 0, genesisHash, operations: { submit: true, simulate: true, confirm: true, read: true } },
          delayMs: 1,
        },
      };
      sent.length = simulated.length = 0;
      let error: number | null = null;
      if (reject) {
        if (!adapter) error = x.errorCode(await env.expectRejection([ix]));
        else
          try {
            const preview = createMemoryOperationStore();
            try {
              await (await createTransactionCoordinator({ ...job, store: preview })).prepareExecution();
            } finally {
              preview.close();
            }
          } catch (e) {
            const failure = e as { code?: string; cause?: { InstructionError?: [number, { Custom: number }] } };
            if (failure.code !== "SIMULATION_FAILED") throw e;
            error = failure.cause?.InstructionError?.[1]?.Custom ?? null;
          }
        const code = x.idl.errors?.find((e) => e.msg === "unsettled order")?.code;
        assert.ok(Number.isSafeInteger(error) && error === code, "Unexpected preview error");
      } else if (!adapter) await env.perform(payer, ix);
      else {
        const status =
          action === "rebate"
            ? await protectedHandoff(adapter, job, () => vm.getClock().unixTimestamp)
            : token
              ? await adapter.schedule(job, async () => (await env.read(actor)).remaining === amount)
              : await adapter.perform(job);
        assert.equal(status, "completed");
      }
      assert.equal(sent.length, reject ? 0 : 1);
      const packet = reject ? simulated.at(-1)! : sent[0];
      const tx = decodeTransaction(getTransactionEncoder().encode(packet));
      assert.ok(tx.version === 0 && tx.signerAddresses.length === 1 && tx.feePayer === payer.address);
      const { instructions, computeUnits } = shadowInstructions(tx.instructions, [ix], lane === "C");
      if (computeUnits !== undefined) computeLimits++;
      const after = bankDigest(vm, accounts);
      assert.ok(reject ? after === before : after !== before);
      assert.equal(await verify(), "verified");
      const end = funds();
      assert.ok(
        start[4] - end[4] === expected.tokens && start[5] - end[5] === expected.lamports && start[6] - end[6] === expected.sponsorReturn,
        "Unbalanced source",
      );
      rows.push({
        action,
        operation,
        amount,
        payer: tx.feePayer,
        signers: tx.signerAddresses,
        instructions,
        before,
        after,
        effects: await effects(),
        outcome: reject ? "rejected" : "completed",
        error,
        ...(!reject && { signature: getSignatureFromTransaction(packet) }),
        blockhash: tx.lifetimeToken,
      });
    }
    assert.ok((await env.read(a)).remaining === 0n && (await env.read(b)).remaining === 0n && (await env.read(a)).funding === 0n);
    return { rows, computeLimits };
  } finally {
    store?.close();
  }
}

export function privateInputs(env: NodeJS.ProcessEnv) {
  const { TYPEHELM_MMO_ROOT: source, TYPEHELM_MMO_BASELINE: baseline } = env;
  if (source === undefined && baseline === undefined) return null;
  if (!source || !baseline) throw Error("Both MMO inputs are required");
  return { source, baseline };
}

// Keep the older qualification gate strict. This comparison explicitly reports layout drift on a new snapshot.
export async function withShadowBuilds<T>(
  source: string,
  baseline: string,
  run: (paths: { a: string; b: string; c: string; input: string; programs: number; layoutChanges: string[] }) => Promise<T>,
  includeReference = false,
) {
  assert.notEqual(baseline, realpathSync(sdkRoot));
  const work = mkdtempSync(join(tmpdir(), "typehelm-shadow-"));
  const previous = process.cwd();
  try {
    const a = join(work, "A"),
      b = join(work, "B"),
      c = join(work, "C");
    const input = snapshot(source, a, includeReference);
    assert.equal(snapshot(source, undefined, includeReference), input, "MMO snapshot changed while copying");
    for (const dest of [b, c]) {
      assert.equal(snapshot(a, dest, includeReference), input);
      for (const file of ["market.mjs", "lite.mjs"]) {
        const path = join(dest, "integration", file);
        writeFileSync(path, adaptVersion(file, readFileSync(path, "utf8")));
      }
    }
    const before = build(a, baseline, pins.baseline, undefined, includeReference);
    for (const dir of [b, c]) preparePublicApp(dir, before);
    const after = build(b, sdkRoot, candidateVersion, a, includeReference);
    const names = new Map(Array.from(before, ([name, row]) => [row.idl.address, name]));
    assert.equal(names.size, includeReference ? 9 : 8);
    const layoutChanges: string[] = [];
    for (const [name, left] of before) {
      const right = after.get(name)!;
      for (const field of ["source", "tools", "raw", "binary"] as const)
        assert.ok(left[field] === right[field], name + " " + field + " differs across compilers");
      if (name !== "simfee" && layout(left.idl, names).sha256 !== pins.programs[name].sha256) layoutChanges.push(name);
    }
    // B and C use the same binaries. Only the execution route changes.
    cpSync(join(b, ".scratch"), join(c, ".scratch"), { recursive: true, filter: (path) => !path.endsWith("-keypair.json") });
    return await run({ a, b, c, input, programs: before.size, layoutChanges });
  } finally {
    process.chdir(previous);
    rmSync(work, { recursive: true, force: true });
  }
}

async function qualify(source: string, baseline: string) {
  return withShadowBuilds(source, baseline, async ({ a, b, c, input, programs, layoutChanges }) => {
    const shared = actors();
    const reference = await trial(a, baseline, "A", shared);
    const existing = await trial(b, sdkRoot, "B", shared);
    const adapted = await trial(c, sdkRoot, "C", shared);
    return {
      schema: 1,
      input,
      baseline: pins.baseline,
      candidate: candidateVersion,
      programs,
      layoutChanges,
      version: 0,
      computeLimits: { A: reference.computeLimits, B: existing.computeLimits, C: adapted.computeLimits },
      compiler: compareShadow(reference.rows, existing.rows, "A/B"),
      execution: compareShadow(existing.rows, adapted.rows, "B/C"),
    };
  });
}

// The private harness can change cwd and load native dependencies. Isolate it from Vitest and strip provider credentials.
export function runShadow(input: NonNullable<ReturnType<typeof privateInputs>>) {
  const { HOME, PATH, TYPEHELM_SBF_SDK } = process.env;
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    encoding: "utf8",
    timeout: 600000,
    env: { HOME, PATH, TYPEHELM_SBF_SDK, NO_DNA: "1", TYPEHELM_MMO_ROOT: realpathSync(input.source), TYPEHELM_MMO_BASELINE: realpathSync(input.baseline) },
  });
  if (result.error || result.status !== 0) throw Error("Private MMO comparison failed. Run the qualification script locally for details.");
  return JSON.parse(result.stdout) as Awaited<ReturnType<typeof qualify>>;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const inputs = privateInputs(process.env);
  if (!inputs) throw Error("Set TYPEHELM_MMO_ROOT and TYPEHELM_MMO_BASELINE");
  const { HOME, PATH, TYPEHELM_SBF_SDK, TYPEHELM_MMO_DEBUG } = process.env;
  process.env = { HOME, PATH, TYPEHELM_SBF_SDK, TYPEHELM_MMO_DEBUG, NO_DNA: "1" };
  try {
    const report = await qualify(realpathSync(inputs.source), realpathSync(inputs.baseline));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    if (TYPEHELM_MMO_DEBUG === "1") console.error(error);
    console.error("MMO shadow qualification failed. Use TYPEHELM_MMO_DEBUG=1 only in a private terminal.");
    process.exitCode = 1;
  }
}
