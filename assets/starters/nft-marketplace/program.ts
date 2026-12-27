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
  close,
  require,
} from "typehelm";

export interface Listing {
  seller: Pubkey;
  mint: Pubkey;
  vault: Pubkey;
  price: u64;
  bump: u8;
}

export function list(
  seller: Mut<Signer>,
  listing: Init<Listing>,
  mint: Mint,
  source: Mut<TokenAccount>,
  vault: Mut<TokenAccount>,
  tokenProgram: TokenProgram,
  systemProgram: SystemProgram,
  price: u64,
): void {
  require(price > 0n && mint.decimals === 0n && mint.supply === 1n, "Expected a unique token and a positive price");
  require(mint.mintAuthority === null && mint.freezeAuthority === null, "Revoke mint and freeze authority before listing");
  listing.bump = listing.create(seller, ["listing", seller.key, mint.key]);
  require(source.owner === seller.key && source.mint === mint.key && vault.mint === mint.key, "Wrong seller or mint");
  require(vault.owner === listing.key && vault.amount === 0n && vault.delegate === null && vault.closeAuthority === null, "Unsafe escrow");
  listing.seller = seller.key;
  listing.mint = mint.key;
  listing.vault = vault.key;
  listing.price = price;
  tokenProgram.transfer(source, vault, seller, 1n);
}

export function purchase(
  buyer: Mut<Signer>,
  seller: Mut<AccountInfo>,
  listing: Mut<Listing>,
  vault: Mut<TokenAccount>,
  destination: Mut<TokenAccount>,
  systemProgram: SystemProgram,
  tokenProgram: TokenProgram,
  price: u64,
): void {
  require(buyer.key !== listing.seller && seller.key === listing.seller && price === listing.price, "Check the seller and price");
  require(vault.key === listing.vault && destination.mint === listing.mint && destination.owner === buyer.key, "Wrong asset account");
  systemProgram.transfer(buyer, seller, price);
  tokenProgram.transfer(vault, destination, listing, 1n, ["listing", listing.seller, listing.mint, listing.bump]);
  tokenProgram.closeAccount(vault, seller, listing, ["listing", listing.seller, listing.mint, listing.bump]);
  close(listing, seller);
}

export function cancel(seller: Mut<Signer>, listing: Mut<Listing>, vault: Mut<TokenAccount>, destination: Mut<TokenAccount>, tokenProgram: TokenProgram): void {
  require(seller.key === listing.seller && vault.key === listing.vault, "Wrong seller or vault");
  require(destination.mint === listing.mint && destination.owner === seller.key, "Wrong return account");
  tokenProgram.transfer(vault, destination, listing, 1n, ["listing", listing.seller, listing.mint, listing.bump]);
  tokenProgram.closeAccount(vault, seller, listing, ["listing", listing.seller, listing.mint, listing.bump]);
  close(listing, seller);
}
