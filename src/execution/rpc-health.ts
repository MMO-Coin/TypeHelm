import type { HistoryRpc } from "./reconciliation.js";
import type { LandingSettings } from "./rpc-policy.js";

// Track verified inclusion across polls. An outage can change which endpoint
// supplies history, never the approved submission transport.
export function rpcHealth(primary: HistoryRpc, settings: LandingSettings) {
  const required = new Set(settings.witnesses);
  let source = primary;
  let slot: bigint | undefined;
  let failed: boolean | undefined;
  let fee: bigint | undefined;
  return {
    settings,
    get source() {
      return source;
    },
    witness(rpc: HistoryRpc) {
      return required.has(rpc);
    },
    observe(at: bigint, error: boolean, charge?: bigint | null) {
      if ((slot !== undefined && slot !== at) || (failed !== undefined && failed !== error) || (fee !== undefined && charge != null && charge !== fee))
        return false;
      slot = at;
      failed = error;
      if (charge != null) fee = charge;
      return true;
    },
    select(rpc: HistoryRpc) {
      source = rpc;
    },
  };
}
export type RpcHealth = ReturnType<typeof rpcHealth>;
