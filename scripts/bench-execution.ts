/** Offline capacity and approval qualification. No signing or transport. */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { compileTransaction, blockhash, getAddressDecoder, getTransactionEncoder, type Instruction } from "@solana/kit";
import { createApprovalPlan } from "../dist/authorization/approvals.js";
import { profiles } from "../dist/authorization/policy.js";
import { buildTransactionMessage, estimateTransactionSize } from "../dist/transactions.js";
import { benchmarkPackets } from "./bench-proofs.ts";

const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));

export async function benchmarkApprovals() {
  const rows = [];
  for (const profile of ["council", "development", "governance"] as const) {
    const members = Array.from({ length: profiles[profile].members }, (_, i) => key(i + 1));
    const policy = { profile, members, admin: key(20), programAddress: key(21), genesisHash: key(22), delaySlots: 5n, authorityGeneration: 0n, version: 1n };
    const op = { nonce: 2n, beneficiary: key(23), expiresAtSlot: 500n };
    const plan = await createApprovalPlan(policy, profile === "council" ? { ...op, action: "pause", amount: 0n } : { ...op, action: "credit", amount: 1n });
    const sponsor = key(24);
    assert.throws(() => plan.approve(sponsor, sponsor), { code: "NOT_A_MEMBER" });
    assert.equal(new Set(members.map(plan.receiptAddress)).size, members.length);
    for (const version of [0, 1] as const)
      for (const sponsored of [false, true]) {
        function packet(ix: Instruction, payer: typeof sponsor) {
          const base = { feePayer: payer, instructions: [ix] };
          const request = version === 0 ? { ...base, version } : { ...base, version, computeUnitLimit: 400000, loadedAccountsDataSizeLimit: 8000000 };
          const estimate = estimateTransactionSize(request);
          const tx = compileTransaction(buildTransactionMessage(request, { blockhash: blockhash(key(99)), lastValidBlockHeight: 1n }));
          const wireBytes = getTransactionEncoder().encode(tx).length;
          assert.equal(estimate.version, version);
          assert.equal(wireBytes, estimate.wireBytes);
          return { wireBytes, signers: Object.keys(tx.signatures) };
        }
        const funder = sponsored ? sponsor : members[0];
        const proposal = packet(plan.propose(members[0], funder), funder);
        const votes = members.map((member) => {
          const payer = sponsored ? sponsor : member;
          const vote = packet(plan.approve(member, payer), payer);
          assert.deepEqual(vote.signers, sponsored ? [sponsor, member] : [member]);
          return vote.wireBytes;
        });
        const execute = packet(plan.execute(), funder);
        rows.push({
          version,
          profile,
          sponsored,
          members: members.length,
          threshold: plan.threshold,
          proposalBytes: proposal.wireBytes,
          votes,
          executeBytes: execute.wireBytes,
          thresholdBytes: proposal.wireBytes + votes.slice(0, plan.threshold).reduce((a, b) => a + b, 0) + execute.wireBytes,
        });
      }
  }
  return rows;
}

export async function benchmarkExecution(includeRows = false) {
  const packets = benchmarkPackets(true);
  const rows = packets.rows!;
  assert.equal(rows.length, 6996);
  const coverage = ([0, 1] as const).map((version) => {
    const subset = rows.filter((r) => r.version === version);
    const unique = (field: "depth" | "metadataBytes" | "accounts" | "signers") => [...new Set(subset.map((r) => r[field]))].sort((a, b) => a - b);
    assert.equal(unique("depth").length, 64);
    assert.equal(unique("accounts").length, 16);
    assert.deepEqual(unique("signers"), [1, 2, 3, 4, 5]);
    assert(subset.some((r) => r.sponsored) && subset.some((r) => !r.sponsored));
    const metadata = unique("metadataBytes");
    assert.equal(metadata[0], 32);
    assert.equal(metadata.at(-1), 4096);
    return {
      version,
      cases: subset.length,
      fit: subset.filter((r) => r.fits).length,
      metadata,
      depths: unique("depth").length,
      accounts: unique("accounts").length,
      signers: unique("signers"),
    };
  });
  return { packets: packets.totals, coverage, approvals: await benchmarkApprovals(), ...(includeRows ? { rows } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--rows"));
  console.log(JSON.stringify(await benchmarkExecution(process.argv.includes("--rows"))));
}
