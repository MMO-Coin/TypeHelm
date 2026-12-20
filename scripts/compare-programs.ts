/** Compare the two published CLIs on the same local fixtures and signer, without a cluster. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { address, generateKeyPairSigner, lamports, type KeyPairSigner } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { programHarness, type TestIdl } from "../dist/testing.js";
import { readTar } from "./release-check.ts";

const programs = { counter: "playground/counter.ts", vault: "examples/vault.ts", reward: "playground/reward.ts" };
type Name = keyof typeof programs;
const read = (f: string) => JSON.parse(readFileSync(f, "utf8"));
const id = address(read("demo/typehelm.json").programs.reward.address);
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const out = "out/comparison";
const rounds = 20;
const elapsed = (start: number) => Math.round(performance.now() - start);

async function load(dir: string, brand: "typesol" | "typehelm") {
  const start = performance.now();
  const record = read(brand === "typesol" ? "releases/0.51.0.json" : "releases/typehelm/0.52.0.json");
  const name = "@" + brand + "/cli@" + record.version;
  const root = path.join(dir, brand);
  mkdirSync(root);
  const file = execFileSync("npm", ["pack", name, "--ignore-scripts", "--silent", "--registry=https://registry.npmjs.org/"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  assert.equal(file, record.tarball.name);
  const tgz = readFileSync(path.join(root, file));
  assert.equal("sha512-" + createHash("sha512").update(tgz).digest("base64"), record.tarball.integrity);
  for (const entry of readTar(gunzipSync(tgz))) {
    const dest = path.resolve(root, entry.path);
    assert(dest.startsWith(path.join(root, "package") + path.sep));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, entry.data);
  }
  const compiler: typeof import("../dist/compiler/index.js") = await import(pathToFileURL(path.join(root, "package/dist/compiler/index.js")).href);
  assert.equal(compiler.COMPILER_VERSION, record.version);
  const setupMs = elapsed(start);
  function build(key: Name) {
    const source = readFileSync(programs[key], "utf8").replaceAll('"typehelm"', JSON.stringify(brand));
    const entry = path.join(root, key + ".ts");
    writeFileSync(entry, source);
    return compiler.build(entry, path.join(root, key), id);
  }
  return { name, commit: record.commit, setupMs, build };
}

type Built = ReturnType<Awaited<ReturnType<typeof load>>["build"]>;

async function trial(key: Name, b: Built, owner: KeyPairSigner, other: KeyPairSigner) {
  const svm = new LiteSVM();
  svm.addProgramFromFile(id, b.soPath);
  const t = programHarness(svm, id, b.idl as unknown as TestIdl);
  for (const signer of [owner, other]) {
    const funded = svm.airdrop(signer.address, lamports(1_000_000_000n));
    assert(funded);
    t.ok(funded);
  }
  const state = await t.pda(key, owner);
  const account = key === "vault" ? "vault" : "state";
  const action = key === "counter" ? "increment" : key === "vault" ? "withdraw" : "claim";
  const call = (ix: string, signer = owner, amount?: bigint) => t.ix(ix, amount === undefined ? {} : { amount }, { owner: signer, [account]: state });
  t.ok(await t.send(owner, call(key === "vault" ? "open" : "initialize")));
  if (key === "vault") t.ok(await t.send(owner, call("deposit", owner, 100_000n)));
  const value = async () => {
    const a = await t.account<Record<string, unknown>>(key === "counter" ? "Counter" : key === "vault" ? "Vault" : "Player", state);
    assert(a && a.owner === owner.address);
    return a[key === "counter" ? "count" : key === "vault" ? "withdrawn" : "xp"];
  };
  assert.equal(await value(), 0n);
  const amount = key === "vault" ? 10_000n : undefined;
  const before = t.balance(state);
  const instruction = call(action, owner, amount);
  const payer = t.balance(owner.address);
  const ok = t.ok(await t.send(owner, instruction));
  const after = t.balance(state);
  const successFee = Number(payer - t.balance(owner.address) + before - after);
  assert.equal(before - after, amount ?? 0n);
  assert.equal(await value(), key === "reward" ? 100n : key === "vault" ? 10_000n : 5n);
  const snapshot = svm.getAccount(state)!;
  const rejectedSigner = key === "reward" ? owner : other;
  const rejected = call(action, rejectedSigner, amount);
  const funded = t.balance(rejectedSigner.address);
  const failure = await t.send(rejectedSigner, rejected);
  const code = t.errorCode(failure);
  assert.equal(code, key === "reward" ? 6001 : 6000);
  assert.deepEqual(svm.getAccount(state), snapshot);
  assert("meta" in failure);
  const meta = failure.meta();
  const shape = (ix: typeof instruction) => ({ accounts: ix.accounts?.map(({ address, role }) => [address, role]), data: ix.data });
  return {
    cu: [Number(ok.computeUnitsConsumed()), Number(meta.computeUnitsConsumed())],
    fees: [successFee, Number(funded - t.balance(rejectedSigner.address))],
    logs: [ok.logs(), meta.logs()],
    instructions: [shape(instruction), shape(rejected)],
    snapshot,
    code,
  };
}

function summary(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { median: (sorted[rounds / 2 - 1] + sorted[rounds / 2]) / 2, p95: sorted[Math.ceil(rounds * 0.95) - 1], samples };
}

mkdirSync(out, { recursive: true });
const work = mkdtempSync(path.resolve(out, "run-"));
try {
  const start = performance.now();
  const compilers = [await load(work, "typesol"), await load(work, "typehelm")];
  const results = [];
  let firstPairMs = 0;
  let clang = "";
  for (const key of Object.keys(programs) as Name[]) {
    const builds = compilers.map((c) => c.build(key));
    for (const b of builds) {
      clang ||= b.manifest.clang;
      assert.equal(b.manifest.clang, clang);
      assert.equal(b.manifest.platformTools, "v1.52");
      assert.equal(b.manifest.sbpf, "v0");
    }
    const binaries = builds.map((b) => readFileSync(b.soPath));
    assert.deepEqual(binaries[0], binaries[1]);
    const samples = [[], []] as number[][][];
    let fees: number[] = [];
    for (let n = 0; n < rounds; n++) {
      const owner = await generateKeyPairSigner(),
        other = await generateKeyPairSigner();
      const pair = await Promise.all(builds.map((b) => trial(key, b, owner, other)));
      assert.deepEqual(pair[0], pair[1]);
      if (!firstPairMs) firstPairMs = elapsed(start);
      pair.forEach((t, i) => samples[i].push(t.cu));
      if (n === 0) fees = pair[0].fees;
      else assert.deepEqual(pair[0].fees, fees);
    }
    const bytes = binaries[0].length;
    results.push({
      program: key,
      source: programs[key],
      sourceSHA256: hash(readFileSync(programs[key])),
      binarySHA256: hash(binaries[0]),
      bytes,
      programDataRentLamports: Number(new LiteSVM().minimumBalanceForRentExemption(BigInt(bytes + 45))),
      feeLamports: { success: fees[0], rejected: fees[1] },
      runs: samples.map((rows, i) => ({ compiler: compilers[i].name, success: summary(rows.map((r) => r[0])), rejected: summary(rows.map((r) => r[1])) })),
    });
  }
  const report = {
    rounds,
    address: id,
    toolchain: { clang, platformTools: "v1.52" },
    node: process.version,
    platform: process.platform + "-" + process.arch,
    vm: read("node_modules/litesvm/package.json").version,
    typescript: read("node_modules/typescript/package.json").version,
    sbpf: "v0",
    firstPairMs,
    compilers: compilers.map(({ name, commit, setupMs }) => ({ name, commit, setupMs })),
    results,
  };
  writeFileSync(path.join(out, "samples.json"), JSON.stringify(report, null, 2) + "\n");
  console.log("Matched all program pairs. Wrote out/comparison/samples.json");
} finally {
  rmSync(work, { recursive: true, force: true });
}
