import {
  type AccountInfo,
  type Init,
  type Mint,
  type Mut,
  type Pubkey,
  type Signer,
  type SystemProgram,
  type TokenAccount,
  type TokenProgram,
  type u64,
  type u8,
  AuthorityType,
  require,
} from "typehelm";

export interface Sale {
  issuer: Pubkey;
  mint: Pubkey;
  remaining: u64;
  price: u64;
  bump: u8;
}

export function launch(
  issuer: Mut<Signer>,
  sale: Init<Sale>,
  mint: Mut<Mint>,
  systemProgram: SystemProgram,
  tokenProgram: TokenProgram,
  cap: u64,
  price: u64,
): void {
  require(cap > 0n && price > 0n, "Set a supply cap and a price");
  require(mint.supply === 0n && mint.decimals === 0n && mint.freezeAuthority === null, "Use a fresh whole-token mint without a freeze authority");
  sale.bump = sale.create(issuer, ["sale", mint.key]);
  sale.issuer = issuer.key;
  sale.mint = mint.key;
  sale.remaining = cap;
  sale.price = price;
  // The token program verifies the current mint authority's signature.
  tokenProgram.setAuthority(mint, issuer, AuthorityType.MintTokens, sale.key);
}

export function buy(
  buyer: Mut<Signer>,
  issuer: Mut<AccountInfo>,
  sale: Mut<Sale>,
  mint: Mut<Mint>,
  destination: Mut<TokenAccount>,
  systemProgram: SystemProgram,
  tokenProgram: TokenProgram,
  quantity: u64,
  maxCost: u64,
): void {
  require(quantity > 0n && quantity <= sale.remaining, "Order exceeds available supply");
  require(issuer.key === sale.issuer && buyer.key !== issuer.key, "Check the payment recipient");
  require(mint.key === sale.mint && destination.mint === mint.key && destination.owner === buyer.key, "Check the buyer token account");
  const cost = quantity * sale.price;
  require(cost <= maxCost, "Price exceeds the order limit");
  systemProgram.transfer(buyer, issuer, cost);
  tokenProgram.mintTo(mint, destination, sale, quantity, ["sale", sale.mint, sale.bump]);
  sale.remaining -= quantity;
}
