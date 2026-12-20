import { type Init, type Mut, type Pubkey, type Signer,
  type SystemProgram, type u64, require } from "typehelm";

export interface Counter {
  owner: Pubkey;
  count: u64;
}

export enum CounterError {
  WrongOwner = "Only the owner can increment this counter",
}

export function initialize(owner: Mut<Signer>,
  state: Init<Counter>, systemProgram: SystemProgram): void {
  state.create(owner, ["counter", owner.key]);
  state.owner = owner.key;
  state.count = 0n;
}

export function increment(owner: Signer, state: Mut<Counter>): void {
  require(state.owner === owner.key, CounterError.WrongOwner);
  state.count += 5n;
}
