// Separate Node process using the compiled storage driver and its own connections.
import { openSqliteLeaseStore } from "../dist/execution/node/sqlite-leases.js";

const [file, mode, index] = process.argv.slice(2);
const connections = [];
for (let i = 0; i < (mode === "race" ? 10 : 1); i++) connections.push(await openSqliteLeaseStore(file, { busyTimeoutMs: 5000 }));
process.once("message", async ({ keys, payload }) => {
  if (mode === "crash") {
    const owner = connections[0].acquire(keys[0], "crashing-worker", 120000);
    if (!owner || !(await owner.store.compareAndSwap(keys[0], null, payload))) throw Error("could not reserve operation");
    setInterval(() => {}, 60000);
    process.send(owner.lease);
    return;
  }
  const results = keys.map((id, i) => {
    const contenders = i === 2 ? 10 : Number(index) < (i === 0 ? 2 : 10) ? 1 : 0;
    let wins = 0;
    for (let n = 0; n < contenders; n++) {
      const handle = connections[n].acquire(id, "worker-" + index + "-" + n, 120000);
      if (handle) wins++;
    }
    return { contenders, wins };
  });
  for (const db of connections) db.close();
  process.send(results, () => process.disconnect());
});
process.send("ready");
