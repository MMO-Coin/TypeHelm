import type { Address } from "@solana/kit";
import type { LoadedAddresses } from "../transactions/decode.js";
import { verifiedPlan, type PreparedTransaction } from "../transactions/prepare.js";

type Entry = Readonly<{ table: Address; index: number; address: Address; writable: boolean }>;
export interface LookupRouteReview {
  readonly tables: readonly Address[];
  readonly entries: readonly Entry[];
  readonly loadedAddresses: LoadedAddresses;
  readonly lookupBytes: number;
  readonly verificationSlot: bigint;
  readonly bound: boolean;
}

/** Ordered like the runtime account list, with writable entries across all tables first. */
export function reviewLookupRoute(plan: PreparedTransaction): LookupRouteReview | undefined {
  return verifiedPlan(plan).route;
}
