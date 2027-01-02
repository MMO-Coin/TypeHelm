import type { Base64EncodedWireTransaction } from "@solana/kit";
import { vi } from "vitest";
import type { AuthorizationReference, ProtectedRelay, RelayQuery, RelayReceipt } from "../src/execution/delivery/types.js";
import { authorizeProtectedTransaction } from "../src/execution/delivery/protected.js";
import { transactionExample } from "./transaction-execution.js";

export async function protectedExample(version: 0 | 1 = 0) {
  const fixture = await transactionExample(version);
  // The simulation keeps one in-memory ledger. Calling the public send spy is always a test failure.
  const land = fixture.methods.sendTransaction.getMockImplementation()!;
  const channel = "protected-a";
  const receipt = (query: RelayQuery): RelayReceipt => ({ ...query, receiptId: "receipt-1", status: "accepted" });
  const send = vi.fn(async (query: RelayQuery, packet: Base64EncodedWireTransaction, _signal: AbortSignal) => {
    await land(packet).send();
    return receipt(query);
  });
  const lookup = vi.fn(async (query: RelayQuery, _signal: AbortSignal): Promise<RelayReceipt | null> => receipt(query));
  const relay = { channel, send, lookup } satisfies ProtectedRelay;
  let saved: Base64EncodedWireTransaction | null = null;
  const clock = { now: 90n };
  const now = () => clock.now;
  const save = vi.fn(async (_ref: AuthorizationReference, wire: Base64EncodedWireTransaction, _signal: AbortSignal) => {
    saved = wire;
  });
  const take = vi.fn(async (_ref: AuthorizationReference, _signal: AbortSignal) => {
    const result = saved;
    saved = null;
    return result;
  });
  const custody = { save, take };
  const access = { store: custody, now };
  const window = { notBefore: 100n, expiresAt: 105n };
  const issue = async () => {
    const ref = await authorizeProtectedTransaction(fixture.options, relay, window, fixture.approve, custody, now);
    clock.now = 100n;
    return ref;
  };
  return { ...fixture, receipt, relay, send, lookup, land, clock, window, now, access, issue, custody };
}
