import { isAddress } from "@solana/kit";
import type { TokenIdentity, BalanceTarget, BalanceObservation } from "./types.js";
import { isU64 } from "../../proofs/metadata.js";

const classic = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const extensions = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export function validToken(token: TokenIdentity) {
  return (
    (token.program === classic || token.program === extensions) &&
    isAddress(token.mint) &&
    isAddress(token.owner) &&
    Number.isInteger(token.decimals) &&
    token.decimals >= 0 &&
    token.decimals <= 255
  );
}
function same(a: TokenIdentity | null, b: TokenIdentity | null) {
  return a === null ? b === null : !!b && a.program === b.program && a.mint === b.mint && a.owner === b.owner && a.decimals === b.decimals;
}
export function matchesAsset(target: BalanceTarget, row: BalanceObservation) {
  const { before, after } = row;
  if (!same(target.token, before.token) || !same(target.token, after.token)) return false;
  if (target.token?.program !== extensions) return before.withheld === undefined && after.withheld === undefined && target.withheldDelta === undefined;
  if (before.withheld === undefined && after.withheld === undefined && target.withheldDelta === undefined) return true;
  return isU64(before.withheld) && isU64(after.withheld) && after.withheld - before.withheld === (target.withheldDelta ?? 0n);
}
