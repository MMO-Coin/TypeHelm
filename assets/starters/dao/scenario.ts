import type { Address } from "@solana/kit";
import type { TestProgram } from "typehelm/testing";
import { action, client, read } from "./engine.ts";

export async function scenario(t: TestProgram, user: Address) {
  const chair = await t.wallet(),
    reviewer = await t.wallet();
  const proposal = await t.pda("proposal", chair, 1n);
  t.ok(await t.send(chair, await client.propose({ chair, proposal }, { member: user, reviewer: reviewer.address, id: 1n })));
  t.ok(await t.send(chair, await client.vote({ voter: chair, proposal, ballot: await t.pda("ballot", proposal, chair) }, { support: true })));
  const ballot = await t.pda("ballot", proposal, user);
  return {
    actions: {
      yes: action("Vote for", {}, () => client.vote({ voter: user, proposal, ballot }, { support: true })),
      no: action("Vote against", {}, () => client.vote({ voter: user, proposal, ballot }, { support: false })),
      finalize: action("Finalize vote", {}, () => client.finalize({ proposal })),
    },
    snapshot() {
      const p = read(t, proposal, client.accounts.Proposal)!;
      return { Result: p.final ? (p.approved ? "Passed" : "Declined") : "Pending", For: p.yes, Against: p.no, Deadline: p.deadline };
    },
  };
}
