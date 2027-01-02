import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getAddressDecoder, type Address, type Instruction } from "@solana/kit";
import type { TestProgram } from "@typehelm/cli/testing";
import { bindBusinessOperation, type BusinessOperationBinding } from "@typehelm/cli/execution";

interface Intents {
  bind(key: string, record: object): Promise<BusinessOperationBinding>;
  reopen(key: string): Promise<BusinessOperationBinding>;
}
export interface FixtureContext {
  programs: TestProgram[];
  state(address: Address, type: string): Promise<Record<string, bigint | Address>>;
  slot: bigint;
  submissionIntents(db: DatabaseSync, sdk: { bindBusinessOperation: typeof bindBusinessOperation }): Intents;
}

// Only the driver of an offline scenario may originate a new request.
// Qualifying the same request again uses its persisted binding.
export function newFixtureRequest() {
  return Object.freeze({ intent: getAddressDecoder().decode(randomBytes(32)), requestNonce: randomBytes(8).readBigUInt64LE() });
}

export async function fixtureIntent(
  db: DatabaseSync,
  genesisHash: string,
  context: FixtureContext,
  ixs: Instruction[],
  action: string,
  request: ReturnType<typeof newFixtureRequest>,
) {
  const { programs, state, slot } = context;
  const address = getAddressDecoder();
  const { intent, requestNonce } = request;
  const intents = context.submissionIntents(db, { bindBusinessOperation });
  const save = async (record: object) => {
    const binding = await intents.bind(intent, { genesisHash, action, ...record });
    const reopen = async () => bindBusinessOperation(binding, await intents.reopen(intent));
    return { binding, reopen };
  };
  if (action === "funding") {
    const programAddress = "11111111111111111111111111111111";
    const source = ixs[0].accounts?.[0]?.address;
    const recipients = ixs.map((ix) => {
      assert(ix.programAddress === programAddress && ix.data?.length === 12 && Buffer.from(ix.data).readUInt32LE(0) === 2);
      assert(ix.accounts?.length === 2 && ix.accounts[0].address === source);
      return ix.accounts[1].address;
    });
    const recipientSet = address.decode(createHash("sha256").update(JSON.stringify(recipients)).digest());
    return save({ programAddress, source, recipientSet, intent, requestNonce });
  }
  const primary = action === "route" ? ixs.find((ix) => ix.programAddress === programs[0].programId) : ixs[0];
  assert(primary, "Missing MMO instruction");
  const programAddress = primary.programAddress;
  const program = programs.find((p) => p.programId === programAddress);
  const schema = program?.idl.instructions.find((ix) => ix.discriminator.every((v, i) => v === primary.data?.[i]));
  assert(schema, "Unknown MMO instruction");
  const named: Record<string, Address> = {};
  for (const [index, field] of schema.accounts.entries()) {
    assert(field && typeof field === "object" && "name" in field && typeof field.name === "string");
    const meta: { readonly address: Address } | undefined = primary.accounts?.[index];
    assert(meta && !Object.hasOwn(named, field.name), "Ambiguous MMO accounts");
    named[field.name] = meta.address;
  }
  const { market, position, ledger, sale, receipt, treasury, order, guard, book } = named;
  switch (action) {
    case "buy":
    case "sell":
    case "launch-buy":
      return save({ programAddress, market, sale, intent, tradeNonce: requestNonce, trader: named.trader });
    case "route":
      return save({ programAddress, market, intent, tradeNonce: requestNonce, trader: named.identity ?? named.owner });
    case "deposit":
    case "withdraw":
    case "claim":
      return save({ programAddress, pool: market ?? ledger, position: position ?? named.owner, owner: named.owner, requestNonce });
    case "fund":
      return save({ programAddress, sale, receipt, buyer: named.buyer, requestNonce });
    case "allocate":
    case "claim-opening":
    case "refund":
      if (sale) {
        const opening = await state(sale, "Sale");
        const entitlement = await state(receipt, "Receipt");
        return save({
          programAddress,
          action: action === "refund" ? "opening-refund" : action,
          sale,
          receipt,
          buyer: entitlement.buyer,
          openingNonce: opening.closeTime,
        });
      }
      assert(action === "refund");
    // Match refunds and rebates share the order's authenticated nonce.
    case "sponsor":
    case "rebate": {
      const row = await state(order, "Order");
      return save({ programAddress, book: row.book, order, owner: row.owner, orderNonce: row.nonce });
    }
    case "settle-fees": {
      const account = await state(market ?? sale, market ? "Market" : "Sale");
      assert(typeof account.sequence === "bigint");
      return save({ programAddress, market: market ?? sale, ledger, settlementSequence: account.sequence + 1n });
    }
    case "vest":
      return save({ programAddress, ledger, treasury, requestNonce });
    case "batch":
      return save({ programAddress, market, book, batchSequence: (await state(book, "Book")).sequence });
    case "sample":
    case "refresh-venues":
      return save({
        programAddress,
        action: action === "sample" ? "sample" : "refresh-oracle",
        market,
        oracle: guard,
        refreshBoundary: action === "sample" ? (await state(market, "Market")).sampled : slot,
      });
    default:
      throw Error("Unmapped MMO action: " + action);
  }
}
