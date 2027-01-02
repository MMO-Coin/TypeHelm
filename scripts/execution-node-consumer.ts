import { openSqliteJournal, openSqliteLeaseStore, openSqliteKeeperStore, createKeeper } from "@typehelm/cli/execution/node";
import { inspectExecutionHealth } from "@typehelm/cli/execution";
import { createReservationKeeper, executeProtectedBundle, recoverProtectedBundle, executeReservedWalletTransaction } from "@typehelm/cli/execution/node";
for (const fn of [createReservationKeeper, executeProtectedBundle, recoverProtectedBundle, executeReservedWalletTransaction]) {
  if (typeof fn !== "function") throw Error("Missing reservation or protected bundle helper");
}
const first = await openSqliteJournal("fresh.db", { create: true });
first.close();
const next = await openSqliteJournal("fresh.db");
if ((await inspectExecutionHealth(next)).health !== "clear") throw Error("Journal restart failed");
next.close();
(await openSqliteLeaseStore("leases.db", { create: true })).close();
(await openSqliteKeeperStore("keeper.db", { create: true })).close();
if (typeof createKeeper !== "function") throw Error("Missing keeper");
