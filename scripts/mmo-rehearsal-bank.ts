/** Offline only. The optional private lane runs the compiled Match program on a disposable LiteSVM fork. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AccountRole,
  blockhash,
  compileTransaction,
  generateKeyPairSigner,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  signTransaction,
  type Address,
  type Instruction,
  type Signature,
} from "@solana/kit";
import { buildTransactionMessage, decodeTransaction, readTransaction, type TransactionReadRpc } from "@typehelm/cli/transactions";
import {
  bindBusinessOperation,
  createEconomicVerifier,
  type BusinessOperation,
  type TransactionCoordinatorOptions,
  type VerifyTransactionEffects,
} from "@typehelm/cli/execution";
import { digest, fingerprint } from "./mmo-cutover.ts";
import { layout, pins } from "./qualify-mmo.ts";
import { sdkRoot } from "./mmo-public.ts";

export const scenarios = JSON.parse(readFileSync(new URL("../test/fixtures/adoption/migration-scenarios.json", import.meta.url), "utf8")) as {
  schema: number;
  programSources: string;
  layouts: Record<string, string>;
  compiler: string;
  sdk: string;
  authorityGeneration: string;
  amount: string;
  inventory: string[];
  versions: (0 | 1)[];
  adoption: string[];
  rollback: string[];
};
const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const genesisHash = key(99);
export const fee = 5000n;
export const amount = BigInt(scenarios.amount);
const reply = (value: unknown) => ({ send: async () => value });
export type Outcome = { recipient: bigint; escrow: bigint; remaining: bigint; sponsor: bigint; fee: bigint };
export function checkInstallation(root?: string) {
  const pkg = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8"));
  assert.equal(pkg.name, "@typehelm/cli");
  assert.equal(pkg.version, scenarios.sdk);
  assert.equal(scenarios.compiler, pins.candidate);
  const hashes = [
    pkg.version,
    ...["package.json", pkg.bin.typehelm, "dist/execution.js", "dist/execution/node.js", "dist/transactions.js"].map((f) => fingerprint(join(sdkRoot, f))),
  ];
  if (root) {
    const programs = [...Object.keys(pins.programs), "simfee"].map((name) => {
      const base = join(root, ".scratch", name === "amm" ? "sbf" : name, name);
      const manifest = JSON.parse(readFileSync(base + ".build.json", "utf8"));
      assert.equal(manifest.compiler, scenarios.compiler);
      assert.equal(manifest.sbpf, "v0");
      assert.equal(manifest.binary, fingerprint(base + ".so"));
      const linked = ["core", "launch", "vault", "match"].includes(name);
      assert.equal(manifest.sources[name + ".ts"], fingerprint(join(root, linked ? ".scratch/linked" : "integration", name + ".ts")));
      hashes.push(manifest.binary, fingerprint(base + ".json"), fingerprint(base + ".build.json"));
      const idl = JSON.parse(readFileSync(base + ".json", "utf8"));
      assert.equal(idl.metadata.name, name);
      return { name, idl, linked, source: readFileSync(join(root, "integration", name + ".ts"), "utf8") };
    });
    const names = new Map<string, string>(programs.map(({ name, idl }) => [idl.address, name]));
    assert.equal(names.size, programs.length);
    assert.equal(
      digest(JSON.stringify(programs.map(({ name, source }) => [name, source.replaceAll("\r\n", "\n")]))),
      scenarios.programSources,
      "program sources",
    );
    for (const { name, idl, linked, source } of programs) {
      assert.equal(layout(idl, names).sha256, scenarios.layouts[name], name + " program layout");
      if (linked) {
        let expected = source;
        for (const target of programs.filter((p) => p.linked)) expected = expected.replaceAll(target.name.toUpperCase() + "_PROGRAM_ID", target.idl.address);
        assert.equal(digest(expected), fingerprint(join(root, ".scratch/linked", name + ".ts")), name + " linked identities");
      }
    }
    for (const file of [
      "typehelm-migration",
      "typehelm-operation",
      "typehelm-refunds",
      "typehelm-effects",
      "execution-sdk",
      "market",
      "execution-recovery",
      "confirmation",
    ])
      hashes.push(fingerprint(join(root, "integration", file + ".mjs")));
  }
  return digest(JSON.stringify(hashes));
}

function model(payer: Address, index: number) {
  const operation = {
    genesisHash,
    programAddress: key(100),
    scope: key(42),
    subject: key(43 + index),
    action: "refund",
    nonce: BigInt(index + 1),
    beneficiary: key(10 + index),
  };
  const { programAddress, beneficiary, scope, subject } = operation;
  const ix: Instruction = {
    programAddress,
    accounts: [scope, beneficiary, subject].map((address) => ({ address, role: AccountRole.WRITABLE })),
    data: Uint8Array.of(55, index),
  };
  const original = { recipient: 700n, escrow: amount + 10n, remaining: amount, sponsor: 80n, fee: 0n };
  const state = { ...original };
  const settle = (row: Outcome) => {
    assert.equal(row.remaining, amount);
    row.recipient += row.remaining;
    row.escrow -= row.remaining;
    row.remaining = 0n;
    row.fee += fee;
  };
  const reference = async () => ({ ...original, recipient: original.recipient + amount, escrow: original.escrow - amount, remaining: 0n, fee });
  const verify = createEconomicVerifier(
    {
      operation,
      feeLamports: fee,
      balances: [
        { address: scope, token: null, before: original.escrow, delta: -amount },
        { address: beneficiary, token: null, before: original.recipient, delta: amount },
      ],
      fields: [{ address: subject, program: programAddress, field: "remaining", before: amount, after: 0n }],
    },
    async (tx) => ({
      operation,
      signature: tx.signature,
      slot: tx.slot,
      balances: [
        { address: scope, before: { amount: original.escrow, token: null }, after: { amount: state.escrow, token: null } },
        { address: beneficiary, before: { amount: original.recipient, token: null }, after: { amount: state.recipient, token: null } },
      ],
      fields: [{ address: subject, program: programAddress, field: "remaining", before: amount, after: state.remaining }],
    }),
  );
  return {
    operation,
    ix,
    verify,
    reference,
    blockhash: blockhash(key(20 + index)),
    read: async () => ({ ...state }),
    land: async (wire: string) => {
      const tx = decodeTransaction(wire);
      assert.equal(tx.feePayer, payer);
      assert(tx.instructions.some((item) => item.programAddress === programAddress && item.data?.[1] === index));
      settle(state);
    },
  };
}

export async function localBank(version: 0 | 1, root?: string) {
  const payer = await generateKeyPairSigner();
  const app = (name: string) => import(pathToFileURL(join(root!, "integration", name + ".mjs")).href);
  async function match() {
    const { fixture, lp } = await app("market");
    const { refundIx } = await app("execution-recovery");
    const { matchRecord } = await app("typehelm-effects");
    const { economicOperation } = await app("typehelm-operation");
    const { captureRefund, verifyRefund } = await app("typehelm-refunds");
    const env = fixture();
    const { x, t, vm } = env;
    const f = await env.create(true);
    const { market, mint, protocol } = f;
    const book = await x.pda("book", market),
      escrow = await x.pda("escrow", book);
    Object.assign(env, { f, book, escrow });
    const core = f.order(await f.user()).core;
    t.warp({ unixTimestamp: 20000n });
    await env.cross("open", { pilot: false }, { market, protocol, mint, book, escrow, core });
    async function place() {
      const user = await f.user();
      const { owner, wallet, position } = user;
      const order = await x.pda("order", book, owner);
      await env.run("openPosition", {}, lp(user));
      await env.cross(
        "place",
        {
          nonce: 1n,
          smart: false,
          minDebit: 1n,
          fromSol: true,
          amount,
          partial: true,
          minShares: 1n,
          maxFee: amount,
          low: 1n,
          high: 10n ** 16n,
          end: 20005n,
          expires: 20060n,
        },
        { owner, wallet, order, book, escrow, position, core },
      );
      return { order, owner };
    }
    const users = [await place(), await place(), await place()];
    t.warp({ unixTimestamp: 20060n });
    vm.airdrop(payer.address, 100000000n);
    let snapshot = vm.toBytes();
    return async (index: number) => {
      const { order, owner } = users[index];
      const bank = fixture({ bankSnapshot: snapshot });
      Object.assign(bank, { f, book, escrow });
      const starting: bigint = bank.t.balance(payer.address);
      const receipt = await bank.state(order, "Order");
      const record = matchRecord(genesisHash, x.programId, "refund", book, order, receipt);
      const operation: BusinessOperation = economicOperation(record);
      const original = refundIx(bank, order, receipt);
      const ix: Instruction = {
        programAddress: original.programAddress,
        accounts: original.accounts.map(({ address, role }: { address: Address; role: AccountRole }) => ({ address, role })),
        data: Uint8Array.from(original.data),
      };
      const saved = await captureRefund(bank, record);
      const verify: VerifyTransactionEffects = verifyRefund({ createEconomicVerifier }, bank, record, saved);
      const bankSnapshot = bank.vm.toBytes();

      async function balances(bank: typeof env): Promise<Outcome> {
        const r = await bank.state(order, "Order");
        return {
          recipient: bank.t.balance(owner.address),
          escrow: bank.t.balance(book),
          remaining: r.remaining,
          sponsor: r.funding,
          fee: starting - BigInt(bank.t.balance(payer.address)),
        };
      }
      const before = await balances(bank);
      async function reference() {
        const legacy = fixture({ bankSnapshot });
        assert.deepEqual(await balances(legacy), before);
        await legacy.perform(payer, original);
        const expected = await balances(legacy);
        assert.deepEqual(expected, { ...before, recipient: before.recipient + amount, escrow: before.escrow - amount, remaining: 0n, fee });
        return expected;
      }
      const { rpc } = (await import("@typehelm/cli/testing")).svmConnection(bank.vm);
      return {
        operation,
        record,
        ix,
        verify,
        reference,
        read: () => balances(bank),
        blockhash: blockhash(bank.vm.latestBlockhash()),
        rpc,
        land: async (wire: string) => {
          const signed = decodeTransaction(wire);
          bank.t.ok(bank.vm.sendTransaction(signed));
          snapshot = bank.vm.toBytes();
          assert(bank.vm.getTransaction(getSignatureFromTransaction(signed)));
        },
      };
    };
  }
  const make = root ? await match() : async (i: number) => model(payer.address, i);
  const prior = await make(0);
  const ledger = new Map<Signature, { wire: string; version: 0 | 1 }>();
  const counters = { approvals: 0, sends: 0 };
  const visibility = { hidden: false };
  const history = (signature: Signature) => {
    const found = ledger.get(signature);
    return found ? { slot: 109n, version: found.version, transaction: [found.wire, "base64"], meta: { err: null, fee } } : null;
  };
  const readRpc = { getGenesisHash: () => reply(genesisHash), getTransaction: (sig: Signature) => reply(history(sig)) } as unknown as TransactionReadRpc;
  async function signed(bank: typeof prior, nonce: number) {
    const message = buildTransactionMessage(
      { version: 0, feePayer: payer.address, instructions: [bank.ix] },
      { blockhash: nonce ? blockhash(key(nonce)) : bank.blockhash, lastValidBlockHeight: 700n },
    );
    return signTransaction([payer.keyPair], compileTransaction(message));
  }
  const old = await signed(prior, 0);
  const signature = getSignatureFromTransaction(old);
  const oldWire = getBase64EncodedWireTransaction(old);
  const priorExpected = await prior.reference();
  await prior.land(oldWire);
  ledger.set(signature, { version: 0, wire: oldWire });
  const held = await make(2),
    current = await make(1);
  const binding = await bindBusinessOperation(current.operation);
  const originals = [prior.operation, held.operation, current.operation];
  const records = originals.map((op) => ({
    genesisHash,
    programAddress: op.programAddress,
    action: op.action,
    book: op.scope,
    order: op.subject,
    orderNonce: op.nonce,
    owner: op.beneficiary,
  }));
  const submitted = getSignatureFromTransaction(await signed(held, 27));
  const missed = getSignatureFromTransaction(await signed(current, 28));
  const signatures = [signature, submitted, missed];
  async function historical() {
    const tx = await readTransaction(readRpc, signature, { expectedGenesisHash: genesisHash, commitment: "finalized" });
    assert(tx && tx.err === null);
    assert.equal(await prior.verify(tx, new AbortController().signal), "verified");
    assert.deepEqual(await prior.read(), priorExpected);
    return digest(oldWire);
  }
  function options(accepted: (signature: Signature) => void, readOnly = false) {
    const rpc = {
      getGenesisHash: readRpc.getGenesisHash,
      getAccountInfo: () =>
        reply({
          context: { slot: 101n },
          value: { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] },
        }),
      getLatestBlockhash: () => reply({ context: { slot: 100n }, value: { blockhash: current.blockhash, lastValidBlockHeight: 700n } }),
      getBlockHeight: () => reply(100n),
      simulateTransaction: (wire: string) => ({
        send: async () => {
          const value =
            "rpc" in current
              ? (await current.rpc.simulateTransaction(wire as never, { encoding: "base64", sigVerify: false }).send()).value
              : { err: null, unitsConsumed: 50000n };
          return { context: { slot: 101n }, value: { ...value, fee, loadedAccountsDataSize: 2000000 } };
        },
      }),
      getSignatureStatuses: ([sig]: Signature[]) =>
        reply({ context: { slot: 109n }, value: [!visibility.hidden && ledger.has(sig) ? { slot: 109n, confirmationStatus: "finalized", err: null } : null] }),
      getTransaction: (sig: Signature) => reply(visibility.hidden ? null : history(sig)),
      sendTransaction: (wire: string) => ({
        send: async () => {
          assert(!readOnly, "Reconciliation cannot send");
          assert.equal(++counters.sends, 1);
          const signed = decodeTransaction(wire);
          const sig = getSignatureFromTransaction(signed);
          accepted(sig);
          await current.land(wire);
          ledger.set(sig, { version, wire });
          if (visibility.hidden) throw Error("Lost send acknowledgement");
          return sig;
        },
      }),
    } as unknown as TransactionCoordinatorOptions["rpc"];
    return {
      operation: binding,
      authority: payer.address,
      authorityGeneration: BigInt(scenarios.authorityGeneration),
      rpc,
      request: { version, feePayer: payer.address, instructions: [current.ix] },
      verifyEffects: current.verify,
      policy: { version: 1, maxPriorityFeeLamports: 0n, maxTotalFeeLamports: fee, maxRentLamports: 0n, maxTipLamports: 0n, maxTransactions: 1, maxAttempts: 1 },
      submission: {
        delivery: { kind: "rpc" },
        rpcEvidence: { rpc, genesisHash, version, operations: { confirm: true, read: true, submit: true } },
        maxAttempts: 1,
        timeoutMs: 5000,
        delayMs: 1,
      },
    } satisfies Omit<TransactionCoordinatorOptions, "store">;
  }
  return {
    app,
    current,
    originals,
    records,
    binding,
    signatures,
    historical,
    counters,
    visibility,
    options,
    authority: payer.address,
    approve: async () => {
      assert.equal(++counters.approvals, 1);
      return [payer];
    },
    async inspect(sig: Signature, expected: Outcome) {
      const tx = await readTransaction(readRpc, sig, { expectedGenesisHash: genesisHash, commitment: "finalized", maxSupportedTransactionVersion: 1 });
      assert(tx);
      assert.equal(await current.verify(tx, new AbortController().signal), "verified");
      assert.deepEqual(await current.read(), expected);
      return digest(ledger.get(sig)!.wire);
    },
  };
}
