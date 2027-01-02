// Offline relay fixture. Exit inside send so neither catch nor finally can
// release the SQLite lease or persist a relay acknowledgement.
import { readFileSync, writeFileSync } from "node:fs";
import { deserialize, serialize } from "node:v8";
import { generateKeyPairSigner } from "@solana/kit";
import { executeProtectedBundle, openSqliteLeaseStore } from "@typehelm/cli/execution/node";

const { file, groups, tip, policy, channel, blockhash } = deserialize(readFileSync(0));
const leases = await openSqliteLeaseStore(file);
const payer = await generateKeyPairSigner();
const { genesisHash } = groups[0].operation;
const reply = (value) => ({ send: async () => value });
const rpc = {
  getGenesisHash: () => reply(genesisHash),
  getLatestBlockhash: () => reply({ context: { slot: 100n }, value: { blockhash, lastValidBlockHeight: 700n } }),
  getBlockHeight: () => reply(100n),
  getSignatureStatuses: () => reply({ context: { slot: 101n }, value: [null] }),
  getTransaction: () => reply(null),
  simulateTransaction: () => reply({ context: { slot: 101n }, value: { err: null, fee: 5000n, unitsConsumed: 50000n, loadedAccountsDataSize: 64000 } }),
};
for (const g of groups) {
  g.authority = g.request.feePayer = payer.address;
  for (const ix of g.request.instructions) ix.accounts[0].address = payer.address;
}
const relay = {
  channel,
  atomic: true,
  async send(query, packets) {
    writeFileSync(1, serialize({ groups, query, packets }));
    process.exit(47);
  },
  async lookup() {
    throw Error("Unexpected lookup");
  },
};
const rpcEvidence = { rpc, genesisHash, version: 0, operations: { confirm: true, read: true } };
await executeProtectedBundle(
  {
    leases,
    workerId: "interrupted",
    rpc,
    relay,
    tip,
    policy,
    groups: groups.map((g) => ({ ...g, rpcEvidence })),
    simulateBundle: async () => "verified",
    verifyEffects: async () => "unknown",
  },
  async () => groups.map(() => [payer]),
);
