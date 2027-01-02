import type { HistoryRpc } from "./reconciliation.js";
import { ExecutionError } from "./errors.js";

// Kit RPCs are dynamic proxies. Do not inspect their URLs or attach properties.
const identities = new WeakMap<object, string>();

/** Register a trusted, credential-free provider ID before first use. Recreate
 * this mapping from trusted configuration on each worker and after restart. */
export function bindHistoryProvider<T extends HistoryRpc>(rpc: T, id: string): T {
  if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) throw new RangeError("Invalid history provider ID");
  const key = "named:" + id;
  const prior = identities.get(rpc);
  if (prior && prior !== key) throw new RangeError("History provider already bound");
  identities.set(rpc, key);
  return rpc;
}

function identity(rpc: HistoryRpc) {
  let key = identities.get(rpc);
  if (!key) {
    // Anonymous adapters can be reused in this process only. A new adapter
    // must never silently take over a required witness's role.
    key = "local:" + crypto.randomUUID();
    identities.set(rpc, key);
  }
  return key;
}

export function inheritHistoryIdentity(proxy: HistoryRpc, target: HistoryRpc) {
  identities.set(proxy, identity(target));
  return proxy;
}

export function historyPolicy(primary: HistoryRpc, witnesses: readonly HistoryRpc[] = [], observers: readonly HistoryRpc[] = []) {
  if (!witnesses.length && !observers.length) return;
  const required = witnesses.map(identity).sort();
  const optional = observers.map(identity).sort();
  const ids = [...required, ...optional];
  if (new Set(ids).size !== ids.length || witnesses.includes(primary) || observers.includes(primary) || ids.includes(identities.get(primary) ?? ""))
    throw new ExecutionError("INVALID_EXECUTION_INTENT", "Expected distinct history providers");
  return JSON.stringify(["typehelm:history-policy:v1", required, optional]);
}
