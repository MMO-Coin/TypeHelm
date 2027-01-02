# TypeScript client

Every `typehelm build` writes a typed client next to the program: `<out>/<name>/<name>.client.ts`. It is one file, it
depends only on [`@solana/kit`](https://github.com/anza-xyz/kit) (8.5 or later), and it is rewritten on every build, so
it always matches the program. `typehelm client <idl.json>` writes the same kind of client from an Anchor IDL (Anchor 0.30+
and 1.x), so one client style covers TypeHelm programs and the Anchor programs they talk to. `typehelm client --address
<program id> --url <rpc>` reads the IDL from the chain instead: the canonical Program Metadata IDL (`typehelm idl
publish`, Codama), else Anchor's IDL account (`anchor idl init`), so any deployed Anchor or TypeHelm program with a
published IDL gets a client from its address alone.

```ts
import { ledgerbook } from "./target/ledgerbook/ledgerbook.client.js";

// Instructions: fixed addresses (System Program, token programs, ...) and PDAs are filled in from the IDL.
const create = await ledgerbook.create({ admin: signer }, { title: "grants", approver: null });

// PDAs
const [book] = await ledgerbook.pdas.book({ admin: signer.address, title: "grants" });
const file = await ledgerbook.file({ who: signer, book }, { amount: 100n, note: "rent", memo: null });

// Accounts: decode bytes you already have, or fetch through an RPC.
const bookData = await ledgerbook.accounts.Book.fetch(rpc, book); // { title: string, approver: Address | null, entries: [...], ... }

// Send and confirm (one transaction, signers in the accounts sign too), or simulate
const signature = await ledgerbook.sendInstructions({ rpc, rpcSubscriptions }, signer, [create, file]);
const { err, logs, unitsConsumed, returnData } = await ledgerbook.simulate(rpc, signer, [file]);

// Errors: by name, from a kit SolanaError, a LiteSVM result, a simulation message or a code.
if (ledgerbook.isError(e, "NotApprover")) { /* ... */ }
ledgerbook.errorCode(e); // 6002

// Events written by `emit`, from a transaction's log messages
for (const ev of ledgerbook.parseEvents(logs)) if (ev.name === "Filed") ev.data.amount;

// Return data of an instruction that returns a value, or the value itself by simulation (Anchor's `.view()`)
ledgerbook.returns.total(returnDataBytes); // bigint
await ledgerbook.views.total(rpc, signer, { book }, { status: Status.Approved }); // bigint, nothing sent

// Every Book of the program, or those with given bytes at an offset (after the 8-byte discriminator)
const books = await ledgerbook.accounts.Book.fetchAll(rpc); // [{ address, data }]
const several = await ledgerbook.accounts.Book.fetchMultiple(rpc, [book, otherBook]); // (Book | null)[]

// Live updates, until the AbortSignal aborts
for await (const book of ledgerbook.accounts.Book.watch(rpcSubscriptions, address, { abortSignal })) render(book);
for await (const { signature, event } of ledgerbook.watchEvents(rpcSubscriptions, { abortSignal, rpc })) show(event); // with rpc: emitCpi events too

// Remaining accounts go after the instruction's own (Anchor's `.remainingAccounts([...])`)
await ledgerbook.approveMany({ approver: signer, book }, { indices: [0n, 1n] }, [{ address: extra, role: AccountRole.WRITABLE }]);

// has_one accounts that do not sign, read from the account that names them (Anchor resolves `relations` the same way)
const accounts = await ledgerbook.resolve.someInstruction(rpc, { book }, { signer }); // signers, and what book's fields name

// Events of a fetched transaction (getTransaction, json): log events and emitCpi events from inner instructions
ledgerbook.eventsOf(await rpc.getTransaction(signature, { encoding: "json", maxSupportedTransactionVersion: 0 }).send());
```

Signer accounts take a `TransactionSigner`, which kit uses to sign; an `Address` works too when you sign separately.
Kit's own transaction functions work with the instructions as well; `sendInstructions` is that pipeline in one call.

## Choose a transaction version

Existing calls use v0. To opt in, regenerate your client and pass the result of
`clientTransactionOptions` from `@typehelm/cli/transactions` as the final argument to
`sendInstructions`, `simulate` or a view. For `watchEvents`, pass it as `transactions`
alongside `rpc`. Generated files still import only Kit.

The [worked example](transaction-architecture.md#selecting-a-transaction-version) shows a v1 send
and history lookup. Check [provider and wallet requirements](transaction-v1.md) first. For a
sponsor who needs to review the exact message, use [separate preparation and signing](transaction-planning.md).
The swap, Jito and lookup table planners below keep their existing v0 behavior.

## Run a reviewed proof

Use the [execution SDK](execution-architecture.md#coordinate-a-proof) with the same Kit endpoint and authenticated proof request. Install the optional hash peer before importing this entry point.

```ts
import { createExecutionCoordinator, type ProofCoordinatorOptions } from "@typehelm/cli/execution";

export async function firstReview(options: ProofCoordinatorOptions) {
  const coordinator = await createExecutionCoordinator(options);
  const review = await coordinator.prepareNextExecutionStep();
  return { coordinator, review };
}
```

Save the execution ID before approval. Display the fee payer, signers, exact message, fees and expiry. Pass the original review to the same coordinator after approval. See [restart handling](execution-recovery.md) if the application closes.

## Prepare a proof claim

Install the [proof SDK and its hashing peer](proof-architecture.md). This example takes
a claim checked against the deployed evidence verifier and a pinned cluster. It stops
at review so the caller can inspect the fees, signer set and lifetime.

```ts
import { planProofExecution, type ProofExecutionRequest } from "@typehelm/cli/proofs";
import { prepareTransaction, type TransactionPreparationRpc } from "@typehelm/cli/transactions";

export async function prepareClaim(rpc: TransactionPreparationRpc, input: ProofExecutionRequest) {
  const result = await planProofExecution({ ...input, mode: "prepare" });
  if (result.status === "blocked") return result;
  const { request, preparation, validUntilSlot } = result.selected;
  if (!preparation) throw new Error("Expected simulation settings");
  const plan = await prepareTransaction(rpc, request, preparation);
  if (validUntilSlot !== undefined && plan.verificationSlot >= validUntilSlot)
    throw new Error("Refresh expired proof evidence");
  return { status: "prepared" as const, plan };
}
```

Use the same prepared object for [signing and confirmation](transaction-planning.md).
For a separate payer, let the sponsor call [`prepareNext`](proof-formats.md#sponsored-claims).
After confirmation, use [`readProofTransaction`](proof-formats.md#historical-claim-decoding)
with the signature, cluster, verifier and program address. Check execution status before counting claims.

## What the client contains

| | |
| --- | --- |
| `<program>.<instruction>(accounts, args)` | Builds the `Instruction`. Accounts with a fixed address and PDAs whose seeds are constants, arguments (an Option one with its default too: Anchor's `id.unwrap_or(0)`) or other accounts' keys are optional and filled in; pass one to override. An optional account passed as `null` is left out (sent as the program id, the convention TypeHelm and Anchor share); left undefined, it is filled in like any other. |
| `<program>.<instruction>(accounts, args, remaining?)` | The same, with remaining accounts appended in order (kit `AccountMeta`s). |
| `<program>.accounts.<Name>` | `decode(bytes)`, `encode(value)`, `fetch(rpc, address)`, `fetchMaybe(rpc, address)`, `fetchMultiple(rpc, addresses)`, `fetchAll(rpc, filters?)` (getProgramAccounts by discriminator, plus `{ offset, bytes }` filters), `watch(rpcSubscriptions, address, { abortSignal })`, `discriminator`. `decode` checks the discriminator. |
| `<program>.pdas.<account>(seeds)` | The PDA (address and bump) for each account an instruction derives, also one seeded from its own fields (from the field values). |
| `<program>.returns.<instruction>(bytes)` | Decodes return data. |
| `<program>.resolve.<instruction>(rpc, accounts, args?, { signer? })` | Fills in what needs the chain or the wallet: signer accounts left out (`options.signer`, the default signer, like Anchor's provider wallet), `has_one` accounts that do not sign (read from the account that names them), and PDAs seeded from another account's fields, scalars, strings or bytes (`seeds = [b"vault", book.owner]`: the account is read, then the PDA derived). Given accounts are kept. |
| `<program>.views.<instruction>(rpc, feePayer, accounts, args)` | Simulates an instruction that returns a value and decodes it (throws with the logs if it fails). |
| `<program>.sendInstructions(connection, feePayer, instructions)`, `simulate(rpc, feePayer, instructions)` | One transaction sent and confirmed (kit's sendAndConfirm), or simulated without signatures (error, logs, units, this program's return data). |
| `<program>.errors`, `errorCode(e)`, `isError(e, name)` | The program's errors (6000+), and for TypeHelm programs also every Anchor framework error (`AnchorError` and the constraints raise them) and TypeHelm's runtime errors. |
| `<program>.parseEvents(logs)`, `parseCpiEvents(data)`, `eventsOf(tx)`, `watchEvents(rpcSubscriptions, { abortSignal })` | Events from `Program data:` log lines, from `emitCpi` inner instructions (bytes or base58), from a fetched transaction (both), or live from log subscriptions. |
| Types and codecs | Every defined type as a TypeScript type (`Book`, the decoded value) and an input type (`BookArgs`, which also accepts `number` for 64- and 128-bit integers), with a kit codec (`getBookCodec()`). |

Types follow the program's TypeScript: `u64`/`i64`/`u128`/`i128` are `bigint` (inputs accept `number` too), smaller
integers and floats are `number`, `Pubkey` is kit's `Address`, `string` and `FixedString<N>` are `string`, `Option<T>` is
`T | null`, unit enums are const objects (`Status.Pending`, also usable as a type), and data enums are unions on `kind`,
as in the program. Names are camelCase. For Anchor IDLs, data enums use `__kind`, as Codama-generated clients do. The
file uses no TypeScript-only syntax (no `enum`), so it also runs under Node's type stripping.

Anchor IDLs can also hold types a TypeHelm program does not: `u256`/`i256` are `bigint` (32 bytes, little-endian), and
`Option<Option<T>>` is `Option<T> | null` with kit's `Option` inside, so the three values stay apart: `null` is None,
`none()` is Some(None) and `some(x)` (or `x`) is Some(Some(x)). A type that holds itself through a Vec or an Option
(`enum Shape { Dot, Rec { kids: Vec<Shape> } }`) is encoded and decoded to any depth.

## Set a compute budget before signing

Use `typehelm/compute` with instructions from an existing client. If you installed the CLI under
its published name, import from `@typehelm/cli/compute`. You can keep calling `sendInstructions`
directly when you already know the budget.

```ts
import { optimizeTransaction } from "typehelm/compute";

const plan = await optimizeTransaction(rpc, signer, [create, file], {
  microLamportsPerCU: 10_000n, // Example bid. Choose it for your application.
  maxPriorityFeeLamports: 1_000n,
});
console.log(plan.unitLimit, plan.priorityFeeLamports, plan.transactionFeeLamports);

// After reviewing the quote, send the returned instructions with the same payer.
await ledgerbook.sendInstructions({ rpc, rpcSubscriptions }, signer, plan.instructions);
```

The planner simulates a recent-blockhash v0 transaction twice without signing or sending it.
It measures compute units (CU) at a zero bid, adds 10% headroom and simulates the proposed
instructions with the final bid. It keeps existing instruction positions and appends missing
budget instructions. The returned `wireBytes` includes the signature slots.

- Set `marginBps` from 0 to 10,000 to change the headroom. The lower of `maxUnits` (default
  1,400,000) and an existing explicit limit wins. Check `marginClamped` if you need the full margin.
- The planner keeps an existing bid or defaults to zero. A priority fee cap can lower the bid.
  A lower bid may affect confirmation time. Market pricing is opt-in.
- `transactionFeeLamports` is the final RPC fee, including priority, or `null` if unavailable.
  Set `maxTransactionFeeLamports` to reject an unavailable or excessive quote. This check applies
  to the simulation. The sender obtains a fresh blockhash, and account state can change.
- Failed simulations, invalid measurements, higher compute use on the second pass and oversized
  messages stop planning. Review the error before retrying. Simulation skips signature checks.

At 10,000 micro-lamports per CU, a 200,000 CU limit costs 2,000 lamports in priority fees.
If the transaction uses 50,000 CU, a 55,000 CU limit costs 550 lamports at the same bid.
With no bid, both priority fees are zero. The base fee, rent, token transfers and swap fees
are separate. See [Solana fees](https://solana.com/docs/core/fees).

For offline calculations, `planComputeBudget(unitsConsumed, options)` takes a measurement that
includes the budget instructions. `priorityFeeLamports(unitLimit, microLamportsPerCU)` rounds up
to a whole lamport. The planner reports `originalPriorityFeeLamports` only when the original
instructions include a limit. Otherwise it returns `null` instead of guessing the default.

### Use recent fees for a swap or liquidity change

Pass the exact instructions you intend to sign, including any account setup and slippage checks.
Keep the same payer and order. The planner does not change swap amounts, minimum output or pool fees.

```ts
import { optimizeTransaction } from "typehelm/compute";

const plan = await optimizeTransaction(rpc, payer, instructions, {
  dynamicPriorityFee: { percentile: 50, lookbackSlots: 40, minSamples: 5 },
  maxPriorityFeeLamports: 1_000n,
});
console.log(plan.market, plan.microLamportsPerCU, plan.priorityFeeLamports);
```

The planner asks [getRecentPrioritizationFees](https://solana.com/docs/rpc/http/getrecentprioritizationfees)
for the payer and the distinct writable accounts, such as a pool and its vaults. Each call fetches
fresh data. The defaults above select the median of the per-slot minimum bids in the 40 slots ending
at the blockhash context slot. Zeroes count. A higher percentile selects a higher or equal bid.
These observations cannot predict whether your transaction will land.

Dynamic mode requires a priority fee cap and replaces any price instruction. Omit the fixed
`microLamportsPerCU` option. The observed price is in `plan.market.microLamportsPerCU`, and
`plan.microLamportsPerCU` is the proposed price. Both use micro-lamports per CU. If you set
`maxTransactionFeeLamports`, the planner also reserves the zero-bid simulation's base fee
before sizing the bid. It checks the final quote again. Inspect `plan.market.capped` before signing.

Planning stops if the fee request fails, two samples disagree for one slot, fewer than
`minSamples` distinct slots qualify or the newest eligible sample is over 10 slots old.
Retry with fresh data or choose an explicit fixed bid. For offline estimates, pass the same
samples and context slot to `estimatePriorityFee(samples, contextSlot, options)`.

To reproduce the [CP-Swap comparison](https://github.com/MMO-Coin/TypeHelm/blob/main/showcase/test/raydium-cp-swap.test.ts),
run `pnpm exec vitest run showcase/test/raydium-cp-swap.test.ts` with the showcase fixtures installed.
The test replays swaps, deposits, withdrawals and a combined swap and deposit from matching
LiteSVM snapshots. It compares the payer debit, token balances, pool state and events with SPL Token
and Token-2022 transfer fees. This dynamic pricing test uses synthetic samples. The batch tests
below use prices observed on mainnet.

### Choose a route for one trade

Use `planTransactionRoute` when your app already has up to eight ways to execute
the same trade. Supply a complete instruction list for each alternative. Check
the programs, accounts, input amount and output mint in your app. Keep minimum
output or maximum input checks in each swap instruction.

```ts
import { planTransactionRoute } from "typehelm/compute";

const result = await planTransactionRoute(connection.rpc, payer, [
  { id: "direct", instructions: direct, additionalCostLamports: 0n, expiresAtSlot },
  { id: "alternate", instructions: alternate, additionalCostLamports: 250n,
    lookupTables: [poolTableAddress], expiresAtSlot },
], {
  percentile: 50,
  recentSlots: 10,
  maxPriorityFeeLamports: 1_000n,
  maxTransactionFeeLamports: 6_000n,
  maxTotalCostLamports: 6_250n,
});
console.log(result.selected, result.quotes, result.rejected);
```

Here the alternate swap returns 250 lamports less value. It wins only if it
saves more than 250 lamports in network fees. Set `additionalCostLamports` to
the value of any shortfall and extra costs relative to the best trade quote.
Use zero for equivalent outcomes. Avoid double counting fees already reflected
in token proceeds. The app supplies the conversion to lamports. The router
cannot infer token values or validate quote equivalence from instruction bytes.

The router uses one blockhash and requests local fee samples once per distinct
writable account set. It takes the requested percentile over the last ten slots
by default. With fewer than five distinct samples it uses the 40-slot window.
Set `recentSlots` equal to `lookbackSlots` to use a single window. A short window
can raise the bid when demand rises. Set `minMicroLamportsPerCU` for a price floor.
Historical bids cannot guarantee inclusion.

Each candidate must pass both simulations and afford its target bid. If the
simulation omits the network fee, the router requests `getFeeForMessage` for the
final message. It rejects candidates with missing fees or expired quotes. The
comparison stops if observed slots drift by more than four slots by default.
The router checks `getSlot` at the end when available. If every route fails,
inspect the `AggregateError` and refresh your quotes.

Review `result.plan.instructions` before signing. The router never sends or
splits a trade. Recheck expiry and slippage if signing takes time.

### Adapt the RPC bid as congestion falls

Set `adaptivePriorityFeeBps` to limit how far the planner may lower the
recent percentile bid for each set of writable accounts. For example,
2,500 allows a reduction of up to 25%. Your price floor still applies.

```ts
const result = await planMultiDexSwap(connection.rpc, payer, venues, intent, {
  maxPriorityFeeLamports: 4_000n,
  minMicroLamportsPerCU: 1_000n,
  percentile: 75,
  adaptivePriorityFeeBps: 2_500,
});
console.log(result.selected.microLamportsPerCU, result.selected.congestion);
```

The planner uses the same [writable-account fee samples](https://solana.com/docs/rpc/http/getrecentprioritizationfees)
as the regular route comparison. It needs three consecutive observations
ending at the blockhash slot or one slot earlier. The recent window must
contain at least five distinct slots and meet `minSamples`. The longer
window must contain at least 20 distinct slots and cover at least 75% of
its length. Equal window lengths disable the reduction.

When the data supports a reduction, the bid stays at or above the highest
of the last three minima, the longer-window percentile and the caller's
floor. The planner rounds the permitted discount down. It never raises the
regular bid to meet a higher historical price. The final simulated fee
and token credit determine which swap wins.

The option accepts whole basis points from 0 to 10,000. Omit it to preserve
existing behavior. In `planAdaptiveSwap`, setting it replaces the existing
RPC discount rule, so setting zero disables that discount. The Jito tip
policy stays unchanged. The RPC quotes expose the starting bid and the
reduction in `congestion`. To inspect a bid offline, use
`estimateRoutePriorityFee(samples, contextSlot, options)`.

Lower bids can miss a rebound in demand. Slot minima cannot predict whether
your transaction will land. For time-sensitive swaps, consider keeping the
original bid. From a built checkout, `node scripts/capture-congestion.ts`
prints a fresh mainnet snapshot using read-only calls. The offline replay
in `test/client/routing.test.ts` prices each window before checking the
next slot.

### Compare swap proceeds after fees

Use `planSwapRoute` when different pools return different amounts for the same
input. It ranks up to eight complete routes by the simulated destination credit
minus the network fee and any extra costs you supply. It checks the source debit
and minimum output in the final simulation. Keep the minimum in each on-chain
swap instruction too. Prices can change before execution.

```ts
import { buildSplitSwap, planSwapRoute } from "typehelm/compute";

const intent = {
  owner: trader.address,
  source: usdcAccount,
  destination: wrappedSolAccount,
  inputMint: usdcMint,
  outputMint: wrappedSolMint,
  amountIn: 1_000_000n,
  minimumAmountOut: minimumFromFreshQuote,
};

// Each builder accepts an input amount and minimum output in token base units.
const routes = [
  { id: "direct", instructions: poolA(intent.amountIn, intent.minimumAmountOut), additionalCostLamports: 0n },
  { id: "split", instructions: buildSplitSwap(intent, 7500, poolA, poolB), additionalCostLamports: 0n },
];
const result = await planSwapRoute(connection.rpc, payer, routes, intent, {
  maxPriorityFeeLamports: 1_000n,
  maxTransactionFeeLamports: 6_000n,
});
console.log(result.selected.id, result.selected.amountOut, result.selected.netOutputLamports);
```

The split sends 75% of the input to pool A. Pool B gets the remainder, including
rounding dust. Both legs execute in one transaction. Each builder must enforce
its share of the minimum. A split can consume more compute, so include direct
routes too.

One wrapped SOL base unit equals one lamport. For another output mint, supply a
fresh `intent.outputValue` as `{ lamports, units }` using positive bigints.
The router compares the exact ratios before rounding the displayed value.
Only include costs outside the simulated token credit in `additionalCostLamports`.
Counting pool fees or a quote shortfall twice can change the winner.

Both token accounts must already exist and belong to the specified owner.
The RPC must return pre- and post-simulation balances with mint, owner and token
program information. Missing or conflicting balances disqualify a route. Review
all programs, signers and other account changes yourself. These checks cover
the two named accounts. The planner never signs or sends.

Run `node scripts/capture-swap-routes.ts` to print a fresh read-only mainnet
snapshot. The CP-Swap test uses the committed fixture. It replays four pools'
reserves, trading fees and writable-account fee samples with local tokens in
LiteSVM. It also samples the combined accounts of pools one and three for
split routes. This comparison measures the output of each trade at one point
in time. It cannot predict inclusion or future savings.

### Optimize a swap across venues

Use `planMultiDexSwap` with the same `intent` to let the planner choose how
much to send to each venue. Supply up to six trusted adapters for the same
mint pair. Your app loads the market snapshots and provides the instruction
builders. Each builder must return one exact-input instruction that enforces
its minimum output on chain and writes to both trader token accounts.

```ts
import { bidBookQuote, constantProductQuote, planMultiDexSwap } from "typehelm/compute";

const pair = { inputMint: intent.inputMint, outputMint: intent.outputMint };
const plan = await planMultiDexSwap(connection.rpc, payer, [
  {
    ...pair,
    id: "pool",
    programAddress: pool.program,
    expiresAtSlot: pool.expiresAtSlot,
    quote: constantProductQuote(pool.reserveIn, pool.reserveOut, pool.feeMillionths),
    build: pool.swapExactIn,
  },
  {
    ...pair,
    id: "book",
    programAddress: book.program,
    expiresAtSlot: book.expiresAtSlot,
    inputStep: book.baseLotSize,
    maxInput: book.availableBaseUnits,
    quote: bidBookQuote(book.bids, book.baseLotSize, book.quoteLotSize, book.takerFeeBps),
    build: book.sellExactIn,
  },
], intent, { maxPriorityFeeLamports: 1_000n, maxTransactionFeeLamports: 6_000n });
console.log(plan.selected.allocations, plan.selected.netOutputLamports);
```

Use tradable reserves for a constant-product pool with one input fee. For a
sell order, sort bids from highest to lowest and express each level as
`{ baseLots, quoteLotsPerBaseLot }`. Use a custom synchronous `quote(amountIn)`
for other pricing or fee rules. Return the expected destination credit in raw
units, or `null` if the venue cannot fill the entire amount. Quotes can run
thousands of times, so read from a local snapshot.

The planner checks every valid lot allocation for pairs with up to 2,048
choices. For larger trades it samples the range and refines the best split
it finds. It keeps direct routes first and fills the remaining slots with
the highest estimated pair returns after extra costs. By default up to eight routes
reach simulation. A split runs both legs in one transaction and divides the
minimum output in proportion to the quoted credits. A direct trade can win
when the second leg costs more than it adds.

The winning route has the best simulated net output among the shortlisted
routes. The search can miss a better allocation. By default it covers one token
pair and at most two venues per transaction. Check the selected instructions and
refresh expired snapshots before signing.

### Compare splits when priority fees differ by pool

The best two splits can both use the same busy pool. Set
`optimizeRoutingFees` to keep the original candidates and check up to
four more splits. The planner tries alternatives that leave out each
pool in the leading split, then one that avoids all of them. It fills
any remaining places in quote order.

```ts
const swap = await planMultiDexSwap(connection.rpc, payer, venues, intent, {
  maxLegs: 3,
  maxPriorityFeeLamports: 4_000n,
  optimizeRoutingFees: true,
  optimizeComputeMargin: true,
});
console.log(swap.selected.netOutputLamports, swap.selected.priorityFeeLamports);
```

Each distinct set of writable accounts gets its own fee samples. The planner
ranks simulated credits after network and venue costs. A route with a higher
fee can win if it returns enough additional tokens. The search can still miss
a cheaper route. Up to twelve RPC candidates can increase latency and RPC
usage. Use the default eight if the quote window is short.

This search also works on protected splits and the RPC side of smart and
adaptive comparisons. The Jito side keeps its eight candidates. The search
leaves the bid policy and `minMicroLamportsPerCU` unchanged.

`optimizeComputeMargin` is independent. Enable it for predictable compute
usage only. With both options enabled, a route that exceeds the priority cap
at the default margin gets another chance if the smaller limit fits at the
target bid. The planner checks that limit at a zero bid and again at the
target price. It rejects a change in compute, output or expected fee.
It reports no `computeSavings` for this case because the original paid
message would exceed the cap.

### Limit price impact across pools

Pass a trusted spot quote for the entire input, in raw output units before
fees. Take it from the same snapshot as the pools and refresh it with the
order. For example, if the reference output is 1 USDC, a 20 basis point
cap requires at least 0.998 USDC.

```ts
const plan = await planMultiDexSwap(connection.rpc, payer, venues, intent, {
  maxPriorityFeeLamports: 500n,
  maxLegs: 3,
  priceImpact: { spotAmountOut: 1_000_000n, maxImpactBps: 20 },
});
console.log(plan.selected.priceImpact);
```

The cap accepts whole basis points from 0 through 9,999. The planner
rounds the allowed loss down and keeps any stricter minimum. It divides
the minimum across the legs and checks the simulated credit. Protected
swaps also enforce the slippage floor and repeat the check at preflight.
Read `priceImpact` on the protected result or on the selected multi-DEX
quote. Omit the option to keep the original search and output limits.

`estimatePriceImpact(spotAmountOut, amountOut)` reports the shortfall
in raw units and rounds the loss up to whole basis points. Better fills
report zero. This measure includes pool and transfer fees reflected in the
credit. The planner accounts for network fees and separate venue charges
when ranking routes. A stale reference can reject a good trade or allow
more loss than intended.

With the cap enabled, the planner samples more two-pool allocations and
rebalances three-way splits one pair at a time. This takes more local CPU
time and can still miss the best split. The impact cap alone keeps the
eight-route limit.

From a built checkout, run `node scripts/capture-multi-dex.ts --verify`
to check the finalized Orca and Raydium receipts against mainnet RPC.
The offline tests replay each trade's pool legs at its own slot. Their
combined output excludes any later router deductions. A better split on
historical liquidity does not guarantee a better live fill.

### Discover liquidity and compare three-way splits

`discoverLiquidity` reads Solana mainnet through your RPC. It asks Orca and
Raydium for candidate pool addresses using only the two public mints. To
skip those HTTP requests, pass `{ pools: approvedPoolAddresses }` as the
third argument. The planner accepts up to twelve candidates and returns
the first six supported pools in discovery order.

```ts
import { discoverLiquidity, planMultiDexSwap } from "typehelm/compute";

const snapshot = await discoverLiquidity(connection.rpc, intent);
if (!snapshot.pools.length) throw new Error("No supported pools for this pair");
const venues = snapshot.pools.map(pool => pool.bind(intent));
const swap = await planMultiDexSwap(connection.rpc, payer, venues, intent, {
  maxLegs: 3,
  maxPriorityFeeLamports: 1_000n,
  maxTransactionFeeLamports: 6_000n,
});
console.log(snapshot.contextSlot, swap.selected.allocations, swap.selected.netOutputLamports);
```

The first RPC read identifies the vaults and tick arrays. The second reads
the pool states and their accounts together at one confirmed slot. Inspect
`snapshot.missing` for listing failures and `snapshot.rejected` for unsupported
or invalid accounts. The planner rejects a bank older than the snapshot.
Quotes expire after eight slots by default. Set `ttlSlots` from 1 to 32 and
repeat discovery when the market moves or the quote expires.

By default, discovery covers fixed-fee Orca Whirlpools and Raydium CP-Swap
pools without creator fees, using the original SPL Token program. For Orca,
`concentratedLiquidityQuote` walks initialized ticks in swap order, updating
active liquidity and rounding fees at each crossing. It returns `null` when
the requested fill would need data beyond the loaded arrays. The next
section shows how to include adaptive fees and Token-2022 pools.

`maxLegs: 3` adds a bounded search over three pools. It samples one leg
and optimizes the remaining amount across the other two. The planner keeps
direct trades and reserves room for the best estimated pair and triple
when available. It simulates up to eight routes in total. Each leg must
receive a positive minimum and the sum must equal the original minimum.
A third leg can raise the network fee, so compare net proceeds. This
search only splits one mint pair and does not route through another token.

After building the project, run `node scripts/discover-liquidity.ts` for
read-only USDC to wrapped SOL quotes, or add `--reverse` for the other
direction. These figures exclude network fees. The script never requests
wallet access or submits a trade.

### Compare direct swaps and multi-hop paths

Use `planMultiHopSwap` when a trade can pass through another mint. For
example, a USDC to wrapped SOL trade can go through USDT if the trader
already has a USDT account. The planner builds paths from the directed pools
you supply. Fetch all three pairs together so their quotes overlap.

This example uses Orca's optional `@orca-so/whirlpools-core` package for
adaptive pricing. Omit the import and the `adaptiveFees` option if you only
want fixed fees.

```ts
import { swapQuoteByInputToken } from "@orca-so/whirlpools-core";
import { discoverLiquidity, planMultiHopSwap } from "typehelm/compute";

const rpc = connection.rpc;
const discovery = { adaptiveFees: swapQuoteByInputToken, token2022: true };
const snapshots = await Promise.all([
  discoverLiquidity(rpc, intent, discovery),
  discoverLiquidity(rpc, { inputMint: intent.inputMint, outputMint: usdtMint }, discovery),
  discoverLiquidity(rpc, { inputMint: usdtMint, outputMint: intent.outputMint }, discovery),
]);
const result = await planMultiHopSwap(rpc, payer, snapshots.flatMap(s => s.pools), intent, {
  intermediates: [{ mint: usdtMint, account: traderUsdtAccount }],
  maxPriorityFeeLamports: 1_000n,
  maxTransactionFeeLamports: 6_000n,
});
console.log(result.selected.hops, result.selected.netOutputLamports);
```

The default search compares one or two swaps. Set `maxHops: 3` and supply
the additional directed pools and trader accounts to use two bridge mints.
The planner accepts up to four intermediate mints and 24 directed pools.
It skips cycles and compares up to eight paths in simulation. Each path
runs in one transaction. The router ranks final token credits after
network fees and any extra costs. Splitting a single pair across pools
remains a separate operation in `planMultiDexSwap`.

Each intermediate swap enforces a minimum credit equal to the next swap's
input. By default it commits the full quoted credit. Set `bridgeMarginBps`
to spend less and leave any surplus in the trader's account. The planner
rejects a simulation that spends an existing bridge balance. It gives no
value to leftover bridge tokens when comparing final proceeds. Review
every instruction and refresh the snapshots before signing.

With `adaptiveFees`, discovery reads the Whirlpool oracle and the Solana
clock alongside the pool and tick arrays. The Orca quote engine applies
the fee as the trade crosses ticks. An unavailable quote removes that
fill from consideration. The planner never substitutes the base fee.

With `token2022: true`, discovery checks the mint and vault programs, uses
the current epoch's transfer fee and applies the maximum fee per transfer.
A bridge token can incur two charges, once when received and again when
sent. Quotes already include both charges. For custom pool-side quotes,
`withTransferFees` applies the input fee before pricing and the output fee
afterward. Avoid applying it to an adapter that already returns net credit.

The adapters support plain Token-2022 mints, transfer fees and passive
metadata. They reject unsupported extensions such as transfer hooks and
confidential transfers. Refresh quotes near epoch changes. A successful
simulation cannot guarantee the fee or liquidity at execution.

### Protect a swap before signing

`planProtectedSwap` adds an output floor and a final simulation to the
existing route search. The other planners keep their original behavior.

```ts
import { planProtectedSwap } from "typehelm/compute";

const guarded = await planProtectedSwap(
  connection.rpc,
  payer,
  { kind: "split", venues, maxLegs: 3 },
  intent,
  {
    quotes: recentQuotes,
    maxSlippageBps: 30,
    maxPriorityFeeLamports: 1_000n,
    maxTransactionFeeLamports: 6_000n,
  },
);
const checked = await guarded.preflight();
console.log(guarded.protection.minimumAmountOut, checked.amountOut, checked.transactionFeeLamports);
```

For multi-hop routes, pass `{ kind: "path", pools, intermediates }` instead.
Collect 1 to 64 trusted `{ slot, amountOut }` samples with bigint values in
increasing slot order over at most 64 slots. Use the same pair, input size
and sampling interval. Measure what the trader receives after token fees.

`estimateSlippage` uses the 90th percentile of consecutive price drops,
counting flat or rising prices as zero. It adds a five basis point buffer
and caps the result at `maxSlippageBps`. One sample uses only the buffer.
A wider tolerance can prevent a failed swap, but it also permits a worse fill.
The planner applies the tolerance to the higher of the latest sample and
the route quote. It rounds the allowed loss down and keeps any stricter
`intent.minimumAmountOut`. Set `maxSlippageLamports` to cap this loss using
the output valuation. Keep that valuation current.

For example, a quote of 1,000,000 units and a tolerance of 12 basis points
give a minimum of 998,800 units. If the trader requires 999,500 units, the
planner keeps that higher minimum. Each venue adapter must encode its
assigned minimum in an instruction that the on-chain program enforces.
Simulation alone cannot enforce a price after the trader signs.

The planner adds a read-only marker to the compute limit instruction by
default. [Jito's ordering rules](https://docs.jito.wtf/lowlatencytxnsend/#sandwich-mitigation)
apply only through the Jito Block Engine. The marker cannot guarantee
protection against sandwiches. The planner adds no tip and sends no bundle.
Set `jitoDontFront: false` to omit the marker. Use a trusted simulation RPC
because it can see the entire swap.

Call `preflight()` just before wallet review. It checks the exact unsigned
transaction again for balances, compute usage, fees and expiry. By default
the quote window lasts at most eight slots and can end earlier if a venue
expires. The planner requires two slots of headroom and preflight also
requires ten blocks of blockhash lifetime. On failure or a signing delay,
refresh the quotes and liquidity and plan again. Review the returned
`checked.transaction` and keep its message unchanged when signing.
The helper never signs or submits a swap. Conditions can change after simulation.

### Submit a swap through Jito

Use `planPrivateSwap` when you want to submit a signed mainnet swap to the
Jito Block Engine. It supports the same split and multi-hop inputs as
`planProtectedSwap`. The existing planners never add a tip or submit a swap.

```ts
import { planPrivateSwap, readJitoTipFloor } from "typehelm/compute";

const tipFloor = await readJitoTipFloor();
const swap = await planPrivateSwap(connection.rpc, payer, { kind: "split", venues }, intent, {
  cluster: "mainnet",
  quotes: recentQuotes,
  maxSlippageBps: 30,
  tipFloor,
  tipPercentile: 25,
  maxTipLamports: 2_500n,
  maxTotalCostLamports: 8_000n,
});
const checked = await swap.preflight();
console.log(swap.tip, swap.selected.totalCostLamports, checked.amountOut);

// In a separate approval step, review the accounts, amount, minimum,
// fee payer and costs. Ask the wallet to sign checked.transaction only.
async function submitApprovedSwap(signed: typeof checked.transaction) {
  return swap.submit(signed);
}
```

The default bid uses the 25th percentile of recently landed tips. You can
also choose 50, 75, 95 or 99. The feed expires after two minutes. The
planner respects Jito's 1,000 lamport minimum and your `maxTipLamports`.
Check `swap.tip.capped` to see whether your limit reduced the bid. A lower
bid can miss the auction. A tip adds cost compared with an otherwise
identical transaction that pays no tip.

The planner follows [Jito's bundle bidding rules](https://docs.jito.wtf/lowlatencytxnsend/#tips)
and sets the priority bid to zero. It picks one of eight pinned tip accounts
at random and keeps it out of lookup tables. The swap and tip use one
transaction, so a failed swap rolls back the tip. Network fees may still
apply. `transactionFeeLamports` covers the network fee. `totalCostLamports`
also includes the tip and any extra venue costs. The planner rejects routes
over `maxTotalCostLamports`.

The simulation RPC sees the unsigned swap. Use a trusted provider and a
wallet that can sign without broadcasting. The SDK checks the cluster,
repeats the unsigned simulation and verifies the wallet signatures against
the same message. Only `submit` sends signed bytes. It sends one
[single-transaction bundle](https://docs.jito.wtf/lowlatencytxnsend/#sendbundle)
to Jito. It never retries or falls back to a public RPC. Jito and the
validator can see the transaction. Landing and sandwich protection remain
uncertain.

A receipt records submission. Wait at least a second before calling
`getJitoBundleStatus(receipt)` from `typehelm/compute`. A null result
means the status is unknown. If submission throws
`JitoSubmissionError`, check its `signature` on chain before considering
another trade. A timeout can occur after Jito has accepted the bundle.

### Compare RPC and Jito swap costs

`planSmartSwap` builds each swap path once and compares its submission
options on one recent blockhash. Use `mode: "compare"` only when ordinary
RPC submission is acceptable. Use `"private-only"` to exclude that option.
Both modes simulate unsigned transactions through your RPC provider.

```ts
import { planSmartSwap } from "typehelm/compute";

const result = await planSmartSwap(connection.rpc, payer, { kind: "split", venues }, intent, {
  cluster: "mainnet",
  mode: "compare",
  quotes: recentQuotes,
  maxSlippageBps: 30,
  maxPriorityFeeLamports: 4_000n,
  maxTipLamports: 3_000n,
  maxTotalCostLamports: 9_000n,
});
const checked = await result.swap.preflight();
console.log(result.channel, result.swap.selected.totalCostLamports, checked.amountOut);
```

The RPC option uses [recent priority fees](https://solana.com/docs/rpc/http/getrecentprioritizationfees)
for the writable accounts in each route. The Jito option reads the current
tip floor unless you supply `tipFloor`. The planner ranks simulated output
after fees, tips and venue costs. A zero slot minimum or a low tip cannot
guarantee execution. Compare up to eight paths per channel. Each eligible
candidate can take two simulations, so keep the list short for fast markets.

Review the selected transaction before signing. Only the Jito result has
`result.swap.submit`. For an RPC result, use your normal wallet submission
flow with the exact message returned by preflight. The planner never sends a
trade or switches channels after signing.

#### Use your own bundle history

Without a `landing` policy, the planner uses the 25th tip percentile subject
to your cap and returns `landing: null`. The public tip feed describes bids
that landed. It cannot tell you how often your bundles landed.

For each accepted bundle, save its receipt ID, original submission time and
tip locally. Poll [Jito's in-flight statuses](https://docs.jito.wtf/lowlatencytxnsend/#getinflightbundlestatuses)
within five minutes, in groups of up to five IDs. Respect the endpoint rate
limit. Keep pending attempts in the history even when a later poll fails.

```ts
import { readJitoLandings, evaluateJitoLanding } from "typehelm/compute";

// attempts contains { bundleId, submittedAtMs, tip } for each submission.
const updates = await readJitoLandings(attempts);
const landing = {
  observations: [...previousObservations, ...updates],
  minLandingBps: 8_000,
  minResolved: 10,
  windowMs: 900_000,
};
console.table(evaluateJitoLanding(landing));
// Pass landing in the next call to planSmartSwap.
```

Keep comparable markets and transaction sizes together. Each bundle counts
once in its original tip percentile. Capped bids do not count toward an
uncapped percentile. The default window is 15 minutes with ten resolved
attempts per tier. Keep at most 10,000 observations and trim older entries.

`landingBps` counts landed bundles among resolved attempts. For eligibility,
`lowerBoundBps` also includes unknown attempts in the denominator. For
example, eight landed bundles, two failures and two pending bundles give
8,000 and 6,666 basis points respectively. This tier misses an 8,000 basis
point target. A bundle can land without the swap succeeding. Check execution
separately with `getJitoBundleStatus`.

The planner uses the cheapest qualifying percentile that fits the tip cap.
If none qualifies, compare mode considers only RPC routes and private-only
mode returns an error. The historical rate cannot predict the next auction.

### Track receipts and adapt swap fees

Use `planAdaptiveSwap` to record Jito receipts as your app trades. Keep one
`JitoLandingTracker` per directed mint pair and trading strategy. The tracker
starts empty. It never creates trades to collect data.

```ts
import { JitoLandingTracker, planAdaptiveSwap } from "typehelm/compute";

// Create this once for the pair. Reuse it across quotes and approvals.
const tracker = new JitoLandingTracker(intent);
const result = await planAdaptiveSwap(connection.rpc, payer, { kind: "split", venues }, intent, {
  cluster: "mainnet",
  mode: "compare",
  quotes: recentQuotes,
  maxSlippageBps: 30,
  maxPriorityFeeLamports: 4_000n,
  maxTipLamports: 3_000n,
  maxTotalCostLamports: 9_000n,
  tracker,
  targetLandingBps: 8_000,
});
const checked = await result.swap.preflight();
console.log(result.channel, result.decision.reason, result.swap.selected.totalCostLamports);
```

Review the exact transaction before signing. On a Jito route, an explicit
`result.swap.submit(signed)` records the accepted bundle ID, signature,
submission time and tip. If the receipt says `tracked: false`, keep it for
reconciliation. Jito accepted the bundle even though the tracker could
not record it. Do not submit it again. An RPC swap, a rejected submission
or a timeout without a receipt contributes no evidence to the Jito rate.

Call `await tracker.refresh()` regularly from your application's scheduler,
or run `tracker.monitor(signal)` as a separate task. Stop it with an abort
signal. Handle cancellation and transport errors in that task. Failed polls
leave the last known outcomes intact. Each tracker polls at most once per
second in batches of up to five IDs. Coordinate trackers and submissions
across the app to respect [Jito's shared rate limit](https://docs.jito.wtf/lowlatencytxnsend/#rate-limits).

The tracker checks in-flight status for five minutes and looks for
confirmation on landed or older unresolved receipts for up to 15 minutes
from submission. It matches both the bundle ID and transaction signature
before counting a confirmed execution. `tracker.report()` separates landed
bundles, delivery failures, unknown outcomes and confirmed swap results.
`confirmedTipsLamports` sums the recorded tips for successful confirmations.
It excludes network fees. An empty history returns a null landing rate.

To resume after a restart, save `tracker.snapshot()` in trusted private
storage and pass that string to `JitoLandingTracker.restore`. The snapshot
contains identifiers that can link trades. Keep it out of logs and source
control. The tracker holds up to 10,000 receipts for at most 24 hours.
The SDK never writes the snapshot to disk.

#### How the bid changes

The adaptive target guides the next bid. Use `planSmartSwap` with a
`landing` policy when you require a minimum historical rate before bidding.

- Jito starts at the 25th tip percentile. By default, ten resolved attempts
  within 15 minutes are required before misses can justify a higher tier.
  Unresolved results alone cannot raise the bid. The default ceiling is
  the 75th percentile. Your lamport caps still apply.
- The planner prefers the cheapest qualifying tier. After five minutes
  without a bid at the next cheaper tier, it can try that tier again.
  Adjust `retryLowerAfterMs`, `minResolved`, `windowMs` or `maxPercentile`
  for your market. If all allowed tiers have enough evidence of misses,
  compare mode considers RPC alone and private-only mode stops.
- On an RPC route, the planner can lower the priority bid after three
  consecutive fresh slot minima below the recent percentile. It uses the
  highest of those three minima, subject to `minMicroLamportsPerCU`.
  It requires at least five recent samples. A gap or a single low sample
  keeps the original bid. A lower bid may take longer to land.

### Reduce the compute margin on a paid swap

Solana charges the [priority fee](https://solana.com/docs/core/fees/compute-budget)
on the requested compute limit. If a route uses a predictable amount of
compute, you can ask TypeHelm to try a smaller limit at the same CU price.

```ts
const swap = await planProtectedSwap(connection.rpc, payer, liquidity, intent, {
  quotes: recentQuotes,
  maxSlippageBps: 30,
  maxPriorityFeeLamports: 4_000n,
  optimizeComputeMargin: true,
});
const savedLamports = swap.plan.computeSavings?.lamports ?? 0n;
const checked = await swap.preflight();
```

This option also works in `planMultiDexSwap` and on RPC candidates in smart and adaptive swaps.
Leave it off to keep the usual 10% margin, or set `marginBps` separately
for an explicit margin. The planner rejects requests that specify both.

The planner first checks the usual budget. If the probe and priced simulation
use identical compute, it tries a smaller limit only when the fee would
fall by at least one lamport. It keeps at least 5% or 500 extra CUs,
whichever is larger, and includes any additional units that fit at that fee.
It skips the adjustment for clamped limits and zero bids. The fee caps apply
throughout. A changed output, compute count or unexpected fee during the
extra simulation disqualifies that route.

The extra RPC round trip can age a quote. A smaller margin also increases
the risk of exhausting compute if a pool changes before execution.
Use the default for unpredictable routes. `computeSavings` measures the
difference between two verified fee quotes for the same route.

### Replay a finalized swap receipt

`replaySwapCost` from `typehelm/compute` models a successful legacy or v0
transaction with a base fee of 5,000 lamports per signature. Pass the
transaction's `meta.fee` as `feeLamports`, signature count as `signatures`,
`meta.computeUnitsConsumed` as `unitsConsumed`, and the original
`unitLimit` and `microLamportsPerCU`. Use a null limit only for an implicit
limit with a zero bid. The helper rejects inconsistent fee breakdowns.

The returned `standard` and `optimized` estimates use the historical compute
count and original bid. They retain the original fee if switching would
cost as much or more. These estimates cover the whole transaction, including
other venues in a routed swap. They exclude token costs, rent and separate
tip transfers. A lower historical estimate cannot establish that a modified
transaction would have landed.

In a source checkout, `test/fixtures/transactions/mainnet-swap-replays.json`
contains finalized WSOL/USDC swaps. From the repository root, run
`node scripts/capture-swap-replays.ts --verify` to check the public receipts
again. Without that flag the script prints a new sample. Both modes use
read-only RPC methods. The offline CP-Swap test reconstructs the Raydium
leg from its event reserves, input and fee rate. It checks the output and
local wallet debit on both programs. Other instructions in the original
transaction stay outside this execution test.

### Retry a signed RPC swap

Use `submitSwapWithRetry` when the wallet signs a transaction and leaves
delivery to your app. Pass the original object from `planProtectedSwap`, or
`result.swap` from a smart or adaptive plan with `result.channel === "rpc"`.
If your wallet already sent the swap, check its signature instead.

```ts
import { getSwapStatus, submitSwapWithRetry } from "typehelm/compute";

// The wallet reviewed and signed the transaction returned by swap.preflight().
// This call sends it through the same RPC that planned the swap.
const delivery = await submitSwapWithRetry(swap, signed, {
  maxAttempts: 2,
  delayMs: 400,
  sendTimeoutMs: 1_500,
  abortSignal: AbortSignal.timeout(8_000),
});
if (delivery.status === "unknown" || delivery.status === "processed") {
  // Save the original signature and check it again from your status screen.
  const latest = await getSwapStatus(connection.rpc, delivery.signature);
}
```

Each plan allows one submission session. The helper verifies the wallet's
signatures and keeps the signed bytes fixed. Before each send it checks
signature history and repeats the protected simulation, including output,
fee, compute and expiry checks. It keeps RPC preflight enabled and sets
`maxRetries` to zero so the helper controls rebroadcasts.

By default the helper allows two sends, including the first. It waits 400 ms
before checking delivery and doubles the wait after each send. You can set
`maxAttempts` to 1 through 3, `delayMs` to 200 through 2,000 and
`sendTimeoutMs` to 200 through 10,000. The send timeout uses the transport's
abort signal. Pass a separate `abortSignal` to bound the whole operation.

- `confirmed` means the RPC reported a successful confirmed or finalized swap.
  A `failed` swap reached that commitment with an error and may have paid a fee.
- `processed` stops rebroadcasts while the result is still provisional.
- `blocked` means this call made no send attempt. Check `reason` before
  refreshing the quote or retrying with a healthy RPC.
- `unknown` means a send may have landed. Check the original signature even
  if you cancelled the request. A missing status alone cannot rule out a fill.

Only a missing status after an acknowledgement or a transient delivery error
can lead to another send. A stale status response, changed fee or failed
simulation stops the loop. Market conditions can still change after simulation.
Never approve a replacement until you have reconciled the original trade and
ruled out a second fill. See [Solana's retry guidance](https://solana.com/developers/cookbook/transactions/retry).

Keep private swaps on Jito. This helper rejects private plans and copies of
plans. After an ambiguous Jito submission, `getSwapStatus` can check the
signature through a trusted RPC without sharing the signed transaction.

### Batch related operations

Use `optimizeBatch` when the same payer wants all operations to succeed together. For example,
a deposit can use tokens received from a swap earlier in the same transaction. Build the deposit
with an amount the swap's minimum output can cover, and keep both operations' slippage checks.

```ts
import { optimizeBatch } from "typehelm/compute";

const batch = await optimizeBatch(connection.rpc, payer, [[swap], [deposit]], {
  dynamicPriorityFee: { percentile: 50 },
  maxPriorityFeeLamports: 1_000n,
});
console.log(batch.separateSignatureCount, batch.signatureCount, batch.wireBytes);
// After review, pass batch.instructions to the existing client's sendInstructions once.
```

Supply at least two nonempty groups of fresh instructions. The planner preserves their order,
sets one budget for the whole transaction and simulates the combined execution twice.
`groupOffsets` gives each group's first instruction index. The signature counts assume the
same payer for all groups. Reusing a signer can save a signature fee, but a higher priority bid
can offset that saving. The planner never sends or splits the batch.

The entire v0 message must fit the [transaction limits](https://solana.com/docs/core/transactions).
The planner rejects per-group budget instructions, durable nonce advances, instruction sysvar
reads, signature verification precompiles and changes to shared accounts' signer or write
permissions. Review any program that depends on transaction boundaries. If one instruction
fails on chain, all state changes roll back and the network can still charge the fee.

### Plan the next transaction with address lookup tables

Use `planNextBatch` only when a transaction may end between groups. Keep steps that must
succeed together in one group. For example, a swap and the deposit that depends on its
output can share a group. A separate claim can wait for the next transaction.

```ts
import { planNextBatch } from "typehelm/compute";

const groups = [[swap, deposit], [claim]];
const plan = await planNextBatch(connection.rpc, payer, groups, {
  lookupTables: [poolTableAddress],
  dynamicPriorityFee: { percentile: 50 },
  maxPriorityFeeLamports: 1_000n,
});
console.log(plan.groupCount, plan.boundary, plan.wireBytes, plan.lookup?.bytesSaved);
// Review the plan, then send only these instructions through your generated client.
await client.sendInstructions(connection, payer, plan.instructions);
const remaining = groups.slice(plan.groupCount);
```

After confirmation, refresh quotes and rebuild any remaining groups against the new state.
Each plan has its own fee cap. Confirmed operations stay committed if a later transaction
fails. Use `optimizeBatch` when every group must land together.

The planner takes groups in order and stops before a change in shared account privileges
or a v0 size, account, signature or instruction limit. You can lower `maxWireBytes` (1,232)
and `maxGroups` (64). Dynamic pricing reserves space for the price instruction even if
the bid turns out to be zero. A failed simulation or fee check stops planning. The planner
never retries a failed transaction as smaller operations.

`optimizeTransaction`, `optimizeBatch` and `planNextBatch` accept up to 100 existing
[lookup table addresses](https://solana.com/docs/core/transactions/versioned-transactions)
from the same cluster as the payer's transaction. Pass fresh instructions and use a trusted
RPC. The planner checks table ownership and state, ignores entries added in the current slot
and rejects deactivating tables. Signers, the payer and program IDs stay in the static account
list. The planner compares overlapping table combinations for up to eight useful tables.
With more candidates it chooses the largest remaining coverage first.

Check `plan.lookup.tables` for the tables actually used. Compression saves bytes.
Network fees can fall when those bytes let more operations share one transaction.
Creating and extending a table costs transaction fees and requires a rent deposit.
These three planners only read tables.

### Budget for a shared pool table

Use `planLookupTable` to check whether an entire batch can fit in one v0 packet.
Supply the tables your app already tracks. List only accounts you want to publish
in a shared table, in your preferred order. Pool vaults and oracles often recur.
Leave individual traders' token accounts out of the list.

```ts
import { planLookupTable, planLookupRetirement } from "typehelm/compute";

const quote = await planLookupTable(connection.rpc, payer, groups, {
  lookupTables: knownTables,
  reusableAddresses: sharedPoolAccounts,
  maxRentLamports: 4_000_000n,
});
console.log(quote.action, quote.reason, quote.rentLamports, quote.setupTransactions.length);
```

| Action | What to do next |
| --- | --- |
| `skip` | Check `reason`. The batch may already fit, exceed the deposit budget or lack capacity. For `occupied`, check your table list or retry with a newer slot. |
| `reuse` | Pass `quote.lookupTables` to `planNextBatch` or `optimizeBatch` with fresh instructions. |
| `wait` | Wait for the next slot and read the tables again. |
| `extend` or `create` | Review `addedAddresses`, `table` and the setup cost. Simulate each setup transaction and confirm it before the next one. Save the table address. Wait for warmup and replan the batch. |

The payer acts as table authority. The planner can read another authority's table
but only extends your own. It adds shared keys until the packet fits and credits
the table's existing balance against the RPC's rent quote. It reserves space for
a priority bid by default. Set `reservePrice: false` only for a fixed zero bid.
The byte estimate cannot predict compute usage or whether a swap will succeed.

`maxRentLamports` caps the quoted top-up. It excludes setup fees and cannot enforce
a limit on chain. Refresh the quote if the table changes or a setup transaction
fails. Retrying an extension can append duplicate keys. Only one writer should
manage a table at a time. Neither helper signs or submits transactions.

When all clients have stopped using a table, call
`await planLookupRetirement(connection.rpc, payer, tableAddress)`. Review and
confirm the `deactivate` instruction separately. Call again during cooldown.
The helper returns `wait` until the deactivation slot has aged out of the
cluster's slot history. The `close` instruction returns the remaining balance
to the authority. Allow for both transaction fees before counting the refund.

In the local four-pool CP-Swap test, 14 shared addresses fit the same four swaps
in one transaction as the 31-address table. The smaller table locked 3,210,560
lamports instead of 5,974,080. Creating and populating it in one transaction
cost 5,000 lamports. The test helper used three transactions and paid 15,000.
Both warmed tables charged the same swap fees at each tested bid. For a one-off
swap, compare setup and retirement fees with the cost of sending separate batches.

### Replay mainnet fees locally

From the repository root, run `node scripts/capture-mainnet-fees.ts` to print a new JSON sample.
This read-only command checks the mainnet genesis hash and Raydium WSOL/USDC pool accounts.
It reads recent slot minimums for the pool, vaults and observation account, then samples up to
eight successful finalized transactions involving CP-Swap. These may include other programs.
The windows can differ. A slot minimum of zero says little about the bids in those transactions.

The [saved sample](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/transactions/mainnet-cp-swap-fees.json)
records total network fees in lamports separately from explicit v0 prices in micro-lamports per CU.
The offline CP-Swap tests replay the median slot minimum and each distinct explicit v0 price.
For each price, both paths start from matching LiteSVM snapshots. The test compares payer debits,
pool and token state, and events for two swaps, a swap plus a deposit, and a deposit plus a withdrawal.
The pool state is local. These runs do not measure mainnet confirmation time or predict future fees.

## Safety

An IDL can come from anywhere, so `typehelm client` refuses one whose names are not identifiers, whose discriminators or
seed bytes are not bytes, or whose error codes are not integers, before anything reaches the output. Older (pre-0.30)
Anchor IDLs are refused with a hint to convert them (`anchor idl convert`).

## Limits

- **Errors are matched by code, not by program**: a program this one calls can raise the same error code. Events are
  this program's own: `parseEvents` follows the `Program <id> invoke` / `success` / `failed` lines and reads a
  `Program data:` line only while this program is the innermost one running, and `eventsOf` reads only the `emitCpi`
  inner instructions that call this program (it needs `tx.transaction`'s account keys for that). `parseCpiEvents(data)`
  on its own does not check the program: give it this program's inner instructions only.
- **Not filled in by the builder** (pass them): PDAs seeded from a field of another account's data (`state.owner`;
  `resolve` reads the account and derives them), PDAs whose program is another account's field, and a PDA seeded from
  its own fields (derive it with its `pdas` helper from the values). `typehelm client` prints a note for each. PDAs
  seeded from a field of a struct argument, at any depth (`params.inner.id`), are filled in.
- **Left out, with a note**: instructions, accounts and types using `Option<Option<Option<T>>>` or deeper, and types
  the client cannot express (listed by `typehelm client`).
- **Anchor IDLs**: zero-copy (`bytemuck`) accounts decode and encode at their `#[repr(C)]` offsets as the program sees
  them on SBF (padding included; `packed` and `align` honored; 128-bit integers align to 8). Generic types become one
  type per use with concrete arguments (`Pair<u64, 2>` is `PairU64N2`). Left out, with a note: zero-copy types with
  Rust's own layout (`repr(Rust)`) or holding a non-zero-copy type, and the generic definitions themselves.
- **In tests**: `svmConnection(svm)` from `typehelm/testing` answers the client's RPC calls from LiteSVM, and
  `testProgram(...)` has it as `t.connection` ([test-your-program.md](test-your-program.md)).
- `watchEvents` reads log events of transactions that succeeded (a failed one is skipped); with `rpc` it also fetches each transaction in which the program invoked itself and
  reads its `emitCpi` events (log subscriptions do not carry inner instructions).
