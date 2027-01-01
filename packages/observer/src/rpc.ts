import {
  createHistoricalProviderSet,
  createHistoricalRpcReader,
  HistoryError,
  type HistoricalRpc,
  type HistoricalRpcReader,
  type HistoricalSlot,
} from "@typehelm/history";
import { digest, json, ObserverError, parse, requireInput, type Configuration } from "./config.js";

function transport(endpoint: string, signal: AbortSignal, maxBytes: number): HistoricalRpc {
  function outage(): never {
    throw new HistoryError("PROVIDER_UNAVAILABLE", "Historical RPC temporarily unavailable");
  }
  let sequence = 0;
  function request(method: "getGenesisHash" | "getSlot" | "getBlock", params: string) {
    return {
      async send() {
        const id = ++sequence;
        try {
          const response = await fetch(endpoint, {
            method: "POST",
            redirect: "manual",
            headers: { "content-type": "application/json" },
            signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
            body: `{"jsonrpc":"2.0","id":${id},"method":"${method}","params":${params}}`,
          }).catch(outage);
          if (response.status === 408 || response.status === 429 || response.status >= 500) {
            await response.body?.cancel();
            outage();
          }
          if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
            await response.body?.cancel();
            throw new Error();
          }
          const reader = response.body.getReader();
          const chunks: Uint8Array[] = [];
          let size = 0;
          for (;;) {
            const part = await reader.read().catch(outage);
            if (part.done) break;
            size += part.value.length;
            if (size > maxBytes) {
              await reader.cancel();
              throw new Error();
            }
            chunks.push(part.value);
          }
          const message = parse(Buffer.concat(chunks, size), true) as Record<string, unknown>;
          if (message.jsonrpc !== "2.0" || message.id !== id || Object.hasOwn(message, "error") === Object.hasOwn(message, "result")) throw new Error();
          if (Object.hasOwn(message, "error")) {
            const failure = message.error as { code?: unknown };
            if (method === "getBlock" && Number.isSafeInteger(failure?.code)) throw new BlockError(failure.code as number);
            throw new Error();
          }
          return message.result;
        } catch (error) {
          if (error instanceof BlockError || error instanceof HistoryError) throw error;
          throw new ObserverError("RPC_FAILED", "Read-only RPC request failed or exceeded its response budget.", 1);
        }
      },
    };
  }
  return {
    getGenesisHash: () => request("getGenesisHash", "[]"),
    getSlot: (config) => request("getSlot", json([config])),
    getBlock: (slot, config) => request("getBlock", `[${slot},${json(config)}]`),
  };
}
class BlockError extends ObserverError {
  // History recognizes availability codes without needing the remote message.
  readonly context: { __code: number };
  constructor(code: number) {
    super("RPC_FAILED", "Finalized block read failed.", 1);
    this.context = { __code: code };
  }
}

export function providers(
  specs: readonly string[],
  config: Pick<Configuration, "limits" | "policy">,
  signal: AbortSignal,
  minIndependentSources = 2,
  responseCap = config.limits.maxInFlightBytes,
) {
  const trustedReaders = new Map<HistoricalRpcReader, string>();
  const sources = new Set<string>(),
    origins = new Map<string, string>();
  const binding: string[][] = [];
  requireInput(specs.length <= 4, "At most four RPC providers are supported.");
  for (const spec of [...specs].sort()) {
    const match = /^([a-zA-Z0-9_.-]{1,64})=([a-zA-Z_][a-zA-Z0-9_]{0,127})$/.exec(spec);
    requireInput(match, "Expected --rpc GROUP=ENV_VAR.");
    const group = match[1]!,
      sourceId = match[2]!;
    const value = process.env[sourceId];
    requireInput(value && URL.canParse(value) && !sources.has(sourceId), "Missing or duplicate RPC endpoint setting.");
    const url = new URL(value);
    const host = url.hostname.replace(/\.$/, "");
    const local = ["127.0.0.1", "[::1]", "localhost"].includes(host);
    requireInput(
      (url.protocol === "https:" || (local && url.protocol === "http:")) && !url.username && !url.password && !url.hash,
      "RPC requires HTTPS or loopback HTTP without user info or fragments.",
    );
    const origin = json([url.protocol, local ? "loopback" : host, url.port]);
    requireInput(!origins.has(origin) || origins.get(origin) === group, "One RPC origin cannot represent independent groups.");
    origins.set(origin, group);
    sources.add(sourceId);
    const reader = createHistoricalRpcReader(transport(url.href, signal, responseCap), {
      sourceId,
      expectedGenesisHash: config.policy.scope.genesisHash,
      limits: config.limits,
    });
    trustedReaders.set(reader, group);
    binding.push([sourceId, group, digest(url.href)]);
  }
  const providerSet = trustedReaders.size ? createHistoricalProviderSet(trustedReaders, { minIndependentSources, limits: config.limits }) : undefined;
  async function observe(slot: bigint, legacy: boolean) {
    if (providerSet && !legacy) {
      // Keep single-reader scans lazy across batch boundaries. Only a
      // multi-provider comparison looks ahead for a contradictory skip.
      const endSlotExclusive = providerSet.size > 1 ? config.policy.scope.endSlotExclusive : slot + 1n;
      return providerSet.readSlot(slot, { abortSignal: signal, endSlotExclusive });
    }
    const rows: HistoricalSlot[] = [];
    for (const reader of trustedReaders.keys()) rows.push(await reader.readSlot(slot, { abortSignal: signal }));
    return rows;
  }
  return { observe, trustedReaders, binding, providerSet };
}
export type Providers = ReturnType<typeof providers>;
