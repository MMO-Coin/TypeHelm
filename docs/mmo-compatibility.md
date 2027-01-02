# MMO Liquidity compatibility

TypeHelm 0.60.0 compiled the same eight programs as 0.55.0 with identical IDL files and sBPF v0 binaries. This comparison covers one snapshot of the private application. It does not establish compatibility between different revisions of that application.

## What ran

The P2.9 run used Linux, Node 24, LiteSVM 1.6.1 and the strict Solana platform toolchain. The reference compiler came from tag `v0.55.0` at `f29a81004a04783f0dc45e7d4c410fae99ef39ee`. Each compiler ran 158 offline tests and 1,018 AMM vectors on the same snapshot. The 1,008 successful outputs matched the integer reference exactly. The remaining 10 vectors returned the expected program errors.

| Area                   | Checks                                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------------------------- |
| AMM and LP accounting  | Buy and sell quotes, rounding, share issuance, withdrawals, balances and fee claims                      |
| Opening and graduation | Allocation, refunds, reserve changes, final buy and transfer of custody                                  |
| Earnings and vesting   | Creator credits, settlement timing, treasury release and rounding residues                               |
| Matching and routing   | Escrow refunds, sponsor balances, route selection and rollback across hops                               |
| Keeper recovery        | Restarts, bounded retries, lost acknowledgements and duplicate credit prevention                         |
| Program interfaces     | Account layouts and discriminators, signer and write privileges, PDA seeds, argument ordering and errors |

The runner builds the arithmetic program, four linked programs and three local venue programs. It uses the same disposable program IDs on both sides and checks the linked source hashes, build manifests and toolchain versions. The fixture stores counts and a digest of each IDL with disposable addresses replaced by their program names. The direct comparison of the two builds uses the original bytes. A binary difference stops the run for review. No binary exception was needed.

Each offline suite keeps its original assertions. A test-only observer also compares ordered digests of bigint equality checks, flat balance tuples, numbers in the program error range and AMM output rows. The digests matched across 46,172 bigint observations per compiler, including repeated balance checks. The application's own assertions cover complex account objects.

These counts apply to input digest `9c98ed99b497238c89259b2e1ebc09fcaa5bae685485a5cfb2a9c2ceb1df8bda`. When the application changes, compare both compilers again on one snapshot. Review any new account, seed or error entry against the reference build before changing the layout fixture.

## Reproduce the comparison

For the three-bank comparison on a newer application snapshot, see [MMO execution shadows](mmo-execution.md). The original two-compiler replay still requires the frozen layouts described above.

Use trusted Linux or WSL checkouts with dependencies installed, the SBF SDK available and both CLIs built from the intended sources. Run these commands from the 0.60.0 source checkout. Point the first variable at the private application and the second at the built reference checkout.

```sh
export NO_DNA=1
export TYPEHELM_MMO_ROOT=/path/to/private-application
export TYPEHELM_MMO_BASELINE=/path/to/typehelm-0.55.0
node node_modules/typescript/bin/tsc -p tsconfig.json
node scripts/check-execution-baseline.ts
node scripts/qualify-mmo.ts
```

The last command prints a JSON report with a source snapshot hash, compiler versions, artifact digests, test count and assertion digests. Compare binaries within a single run. Fresh program IDs can change hashes across runs.

The integration test also runs the private comparison when both variables are set. With neither variable set, it checks the fixture format and the comparison logic using synthetic data. Providing just one variable fails the test.

```sh
NO_DNA=1 node node_modules/vitest/vitest.mjs run test/integrations/mmo-compatibility.test.ts
```

## Boundaries

The runner copies regular TypeScript and JavaScript modules from the application's source and integration directories into temporary folders. It checks the input hash again after copying. Only the candidate copy changes its five compiler version assertions. Existing wallets, build directories and market CSVs stay outside the run. The runner removes its temporary copies on completion. Keep optional debug output local.

The comparison uses local test wallets and simulated venues. It sends no live transactions and makes no claim about current pool liquidity, public RPC availability or mainnet execution. The sBPF target describes the program binary. The separate [execution baseline](execution-compatibility.md) checks transaction v0 and v1 and proof formats F1 and F2. The application keeps its own keeper and recovery code during the replay.
