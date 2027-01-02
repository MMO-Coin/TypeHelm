// One SQLite connection per process. The parent releases each wave only
// after all contenders have reported their result.
import { DatabaseSync } from "node:sqlite";
import { openSqliteLeaseStore } from "../dist/execution/node/sqlite-leases.js";
import { acquireExecutionReservation } from "../dist/execution/operation-reservation.js";

const [path, index] = process.argv.slice(2);
const store = await openSqliteLeaseStore(path, { busyTimeoutMs: 5000 });
let owner;
process.on("message", async (message) => {
  if (message === "release") {
    owner?.release();
    owner = null;
    process.send("released");
    return;
  }
  if (message === "stop") {
    owner?.release();
    store.close();
    process.disconnect();
    return;
  }
  if (message.crash) {
    // Interrupt the real driver's transaction immediately after its first insert.
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      if (sql.includes("INSERT INTO execution_leases")) {
        const run = statement.run.bind(statement);
        statement.run = (...args) => {
          run(...args);
          process.send("inside");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        };
      }
      return statement;
    };
  }
  const [primary, ...others] = message.operations;
  owner = await acquireExecutionReservation(store, primary, others, "worker-" + index, { durationMs: 120000, heartbeatMs: 60000 });
  process.send(Boolean(owner));
});
process.send("ready");
