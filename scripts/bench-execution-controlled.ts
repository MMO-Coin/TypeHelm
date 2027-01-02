/** Run the three SDKs against one loopback bank, before the claim is consumed. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { getBase64EncodedWireTransaction, getTransactionEncoder, type createSolanaRpc, type KeyPairSigner } from "@solana/kit";
import type { TemporaryStep } from "@typehelm/cli/proofs";
import type { PreparedTransaction, signPreparedTransaction } from "@typehelm/cli/transactions";
import { readTar } from "./release-check.ts";
import { qualifyRuns } from "./smoke-execution.ts";

const archives = [
  ["p1-13", "77b0aa148277e4de8b6df2aec05195fbbed29945a1972f389e4c9e1aeb832393"],
  ["p2-14-e63fb1", "33b9bf6844ac55c742b187a978925d1c1d6badd16fc00c7a95331a574168efde"],
] as const;

export async function loadReferences(out: string) {
  const modules: (typeof import("@typehelm/cli/transactions"))[] = [];
  for (const [name, hash] of archives) {
    const bytes = readFileSync(new URL("../target/" + name + "/typehelm-cli-0.60.0.tgz", import.meta.url));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), hash, "Baseline archive changed");
    for (const { path, data } of readTar(gunzipSync(bytes))) {
      if (!/^package\/dist\/[a-zA-Z0-9_./-]+\.js$/.test(path)) continue;
      assert(!path.includes(".."));
      const dest = join(out, name, path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, data);
    }
    modules.push(await import(pathToFileURL(join(out, name, "package/dist/transactions.js")).href));
  }
  return modules;
}

export function compareCU(p1: number, p2: number, current: number) {
  assert([p1, p2, current].every((n) => Number.isSafeInteger(n) && n > 0));
  return { p1, p2, current, review: 100 * Math.max(p2, current) > 105 * p1 || 100 * current > 105 * p2 };
}

export async function comparePackets(
  references: Awaited<ReturnType<typeof loadReferences>>,
  rpc: ReturnType<typeof createSolanaRpc>,
  step: TemporaryStep,
  candidate: { plan: PreparedTransaction; signed: Awaited<ReturnType<typeof signPreparedTransaction>>; simulatedCU: number },
  signers: KeyPairSigner[],
) {
  assert(step.preparation);
  const { blockhash, lastValidBlockHeight } = candidate.plan;
  const wire = getTransactionEncoder().encode(candidate.signed);
  const values: number[] = [];
  for (const sdk of references) {
    const prepared = await sdk.prepareTransaction(rpc, step.request, { ...step.preparation, lifetime: { blockhash, lastValidBlockHeight } });
    const signed = await sdk.signPreparedTransaction(prepared, signers);
    assert.deepEqual(getTransactionEncoder().encode(signed), wire, "Controlled transaction bytes changed");
    const result = await rpc
      .simulateTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", commitment: "confirmed", sigVerify: true })
      .send();
    assert.equal(result.value.err, null);
    values.push(Number(result.value.unitsConsumed));
  }
  return { ...compareCU(values[0], values[1], candidate.simulatedCU), wireBytes: wire.length };
}

export function controlledReport(logs: string[], older: boolean) {
  const routes = older ? ["0/F1", "0/F2", "0/sponsored-F2"] : ["0/F1", "0/F2", "0/sponsored-F2", "1/F1", "1/F2", "1/sponsored-F2"];
  const samples = logs.map((log) => {
    const rows = log
      .split(/\r?\n/)
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
    const pairs = rows.filter((r) => r.controlled);
    assert.deepEqual(
      pairs.map((r) => r.version + "/" + r.controlled),
      routes,
    );
    for (const r of pairs) {
      const landed = rows.find((s) => s.name === r.controlled && s.version === r.version);
      assert.equal(landed.wireBytes, r.wireBytes);
      assert.equal(landed.cu, r.current);
      assert(!compareCU(r.p1, r.p2, r.current).review, "Controlled CU increase above 5% requires review");
    }
    return pairs;
  });
  const workload = qualifyRuns(
    logs.map((log) =>
      log
        .split("\n")
        .filter((line) => !line.startsWith('{"controlled":'))
        .join("\n"),
    ),
    older,
  );
  return { samples, workload };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const logs = Array.from({ length: 3 }, () =>
    execFileSync(process.execPath, ["scripts/smoke-proofs.ts", ...args], {
      encoding: "utf8",
      env: { ...process.env, NO_DNA: "1", TYPEHELM_COMPARE_ARCHIVES: "1" },
    }),
  );
  console.log(JSON.stringify(controlledReport(logs, args.includes("--allow-v0-only"))));
}
