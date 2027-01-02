# Transaction instruction policies

An MMO oracle refresh must be the only instruction in its transaction. Bind the policy before handing the request to the coordinator. Use the same request on restart.

```ts
import { withInstructionPolicy } from "@typehelm/cli/transactions";
import { createTransactionCoordinator } from "@typehelm/cli/execution";

const request = withInstructionPolicy(
  { version: 0, instructions: [refresh], feePayer: keeper.address },
  { kind: "isolated" },
);
const coordinator = await createTransactionCoordinator({ ...options, request });
const status = await coordinator.execute(approve);
```

| Policy | What the SDK does |
| --- | --- |
| `standard` | Uses the existing planner. Omitting the helper has the same wire behavior. |
| `isolated` | Requires one application instruction. A compute budget instruction is never allowed. |
| `fixed-layout` | Keeps all instructions in order. A v0 budget, if present, must include an explicit CU limit. |
| `external-budget` | Keeps a reviewed v0 budget or explicit v1 message limits. Both simulations use the reviewed bid. |
| `protected` | Uses the standard planner and requires the specified `protectedChannel`. Any other policy can also specify this channel. |

For v0 isolation, omit all budget fields, including a zero CU price. The SDK simulates twice with the [runtime defaults](https://solana.com/docs/core/fees/compute-budget). The resource report gives the implicit CU upper bound. Builtins can receive less. The SDK rejects a tighter ceiling it cannot enforce, insufficient requested headroom, or a failed simulation before signing. Use `requirePriorityFee: true` when a positive bid is mandatory. That requirement rules out isolated v0.

For v1 isolation the planner sets CU and loaded data limits in the message. Supply a total bid in `priorityFeeLamports` if needed. All existing capability checks apply. For an external v1 budget, include `computeUnitLimit` and `loadedAccountsDataSizeLimit` directly in the request passed to the helper. For v0, include the reviewed budget instructions in the list. The planner checks limits and fee caps without resizing the budget.

The helper records the payer, version, ordered instructions, roles, data and policy settings. Rebuild the request for a new review if any of these change. Keep the bound request intact when passing it to the builder, sizing helper or coordinator. The coordinator binds the policy to the existing operation and verifies the landed message before accepting effects.

For protected delivery, use the coordinator with a matching channel and protected sender. Public RPC submission of a protected plan is refused. Simulation still discloses the unsigned message to the configured RPC. Choose that endpoint accordingly.
