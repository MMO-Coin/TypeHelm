import { deepStrictEqual, strictEqual } from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { address } from "@solana/kit";
import { LiteSVM } from "litesvm";
import type { StarterName } from "../create.js";
import { programHarness, type TestProgram, type FuzzProperty } from "../testing.js";
import { buildForTest, type Workspace } from "../workspace.js";
import { randomWords, type FuzzOptions } from "./fuzz.js";
import type { Scenario } from "./studio-ledger.js";

export async function fuzzProgram(ws: Workspace, name: string, starter: StarterName | undefined, { seed, runs }: FuzzOptions) {
  const built = buildForTest(ws, name);
  const bytes = readFileSync(built.soPath);
  // Only explicit simulation flags load trusted project code. The harness uses fresh local accounts.
  const scenario: Scenario | undefined =
    !starter || starter === "counter" || starter === "vault" ? undefined : (await import(pathToFileURL(path.join(ws.root, "app/scenario.ts")).href)).scenario;
  const property: FuzzProperty | undefined = starter
    ? undefined
    : (await import(pathToFileURL(path.join(ws.root, "tests", name + ".property.ts")).href)).property;
  if (!starter && typeof property !== "function") throw Error("Export a property function in tests/" + name + ".property.ts.");
  const next = randomWords(seed);
  for (let i = 0; i < runs; i++) {
    const svm = new LiteSVM();
    const id = address(built.address);
    svm.addProgram(id, bytes);
    const t = programHarness(svm, id, built.idl);
    const inputs: string[] = [];
    try {
      function integer(min: bigint, max: bigint) {
        const width = max - min + 1n;
        if (width < 1n || width > 1n << 256n) throw Error("Expected an ordered integer range up to 256 bits wide.");
        let word = BigInt(next());
        for (let capacity = 1n << 32n; capacity < width; capacity <<= 32n) word = (word << 32n) | BigInt(next());
        const n = min + (word % width);
        inputs.push(n.toString());
        return n;
      }
      if (starter) await runCase(t, starter, scenario, (min, max) => integer(BigInt(min), BigInt(max)));
      else await property!(t, { seed, run: i + 1, integer });
    } catch (e) {
      throw Error(
        (starter ?? name) + " case " + (i + 1) + " (seed " + seed + ", draws [" + inputs.join(", ") + "]): " + (e instanceof Error ? e.message : String(e)),
      );
    }
  }
  return { starter, property: starter ?? name, cases: runs };
}

async function runCase(t: TestProgram, starter: StarterName, scenario: Scenario | undefined, draw: (min: number, max: number) => bigint) {
  const user = await t.wallet();
  if (starter === "counter") {
    const counter = await t.pda("counter", user);
    const accounts = { authority: user, counter };
    t.ok(await t.send(user, t.ix("initialize", {}, accounts)));
    let sum = 0n;
    for (const by of [draw(0, 1000000), draw(1, 1000000)]) {
      t.ok(await t.send(user, t.ix("increment", { by }, accounts)));
      sum += by;
      strictEqual((await t.account("Counter", counter))?.count, sum, "Counter must equal the sum of increments");
    }
    return;
  }
  if (starter === "vault") {
    const vault = await t.pda("vault", user);
    const accounts = { owner: user, vault };
    t.ok(await t.send(user, t.ix("open", {}, accounts)));
    const rent = t.balance(vault),
      deposit = draw(1, 1000000),
      withdraw = draw(1, Number(deposit));
    t.ok(await t.send(user, t.ix("deposit", { amount: deposit }, accounts)));
    strictEqual(t.balance(vault), rent + deposit);
    t.ok(await t.send(user, t.ix("withdraw", { amount: withdraw }, accounts)));
    strictEqual(t.balance(vault), rent + deposit - withdraw);
    return;
  }
  if (!scenario) throw Error("Expected a scenario export in app/scenario.ts.");
  const app = await scenario(t, user.address);
  const snapshot = () => app.snapshot() as Record<string, bigint | string>;
  const before = snapshot();
  const amount = (key: string) => {
    const n = before[key];
    if (typeof n !== "bigint") throw Error("Expected a bigint metric for " + key);
    return n;
  };
  const advance = (slots: bigint) => t.warp({ slot: t.svm.getClock().slot + slots });
  const send = async (action: string, ...values: bigint[]) => t.send(user, await app.actions[action].instruction(values));
  async function act(action: string, ...values: bigint[]) {
    t.ok(await send(action, ...values));
    return snapshot();
  }
  switch (starter) {
    case "amm": {
      const buy = !!draw(0, 1);
      const input = buy ? draw(10000, 1000000) : draw(2, 1000);
      const net = (input * 997n) / 1000n;
      const tokens = amount("Pool tokens"),
        lamports = amount("Pool lamports");
      const output = buy ? (tokens * net) / (lamports + net) : (lamports * net) / (tokens + net);
      const after = await act(buy ? "buy" : "sell", input, 1n);
      const delta = buy ? output : -input;
      strictEqual(after["Your tokens"], amount("Your tokens") + delta);
      strictEqual(after["Pool tokens"], tokens - delta);
      strictEqual(after["Pool lamports"], lamports + (buy ? input : -output));
      break;
    }
    case "token-launchpad": {
      const n = draw(1, 1000),
        cost = n * amount("Unit price");
      const after = await act("buy", n, cost);
      strictEqual(after["Your tokens"], amount("Your tokens") + n);
      strictEqual(after.Remaining, amount("Remaining") - n);
      strictEqual(after["Issuer balance"], amount("Issuer balance") + cost);
      break;
    }
    case "gaming-rewards": {
      const n = draw(1, 3),
        after = await act("redeem", n);
      strictEqual(after.XP, amount("XP") - 100n * n);
      strictEqual(after.Badges, amount("Badges") + n);
      break;
    }
    case "vesting": {
      const slots = draw(1, 20);
      advance(slots);
      strictEqual((await act("claim")).Claimed, (amount("Allocation") * slots) / 20n);
      break;
    }
    case "staking": {
      strictEqual((await act("stake", amount("Principal"))).Status, "Locked");
      advance(draw(10, 40));
      strictEqual(snapshot().Status, "Ready");
      strictEqual((await act("redeem")).Status, "Redeemed");
      break;
    }
    case "nft-marketplace":
    case "payment-gateway": {
      const nft = starter === "nft-marketplace",
        action = nft ? "purchase" : "pay",
        total = amount(nft ? "Price" : "Total");
      // A mismatched quote must be refused without changing settlement state.
      t.errorCode(await send(action, total + draw(1, 100000)));
      deepStrictEqual(snapshot(), before);
      const after = await act(action, total);
      if (nft) {
        strictEqual(after.Status, "Sold");
        strictEqual(after.Collected, 1n);
        strictEqual(after["In escrow"], 0n);
      } else {
        strictEqual(after.Status, "Paid");
        strictEqual(after["Merchant balance"], amount("Merchant balance") + total);
      }
      break;
    }
    case "dao": {
      const yes = !!draw(0, 1),
        field = yes ? "For" : "Against";
      advance(draw(0, 19));
      strictEqual((await act(yes ? "yes" : "no"))[field], amount(field) + 1n);
      advance(20n);
      strictEqual((await act("finalize")).Result, yes ? "Passed" : "Declined");
      break;
    }
    case "escrow": {
      const a = draw(1, 1000),
        b = draw(1, 500),
        take = !!draw(0, 1);
      strictEqual((await act("make", a, b))["Maker A"], amount("Maker A") - a);
      const after = await act(take ? "take" : "refund");
      strictEqual(after["Maker A"], amount("Maker A") - (take ? a : 0n));
      strictEqual(after["Maker B"], amount("Maker B") + (take ? b : 0n));
      strictEqual(after["Taker A"], amount("Taker A") + (take ? a : 0n));
      strictEqual(after["Taker B"], amount("Taker B") - (take ? b : 0n));
      break;
    }
    default:
      throw Error("No local properties for " + (starter satisfies never));
  }
}
