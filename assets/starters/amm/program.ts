import {
  type Init,
  type Mut,
  type Pubkey,
  type Signer,
  type SystemProgram,
  type TokenAccount,
  type TokenProgram,
  type u64,
  type u8,
  close,
  mulDiv,
  require,
} from "typehelm";

// Single LP, SOL against one classic SPL mint. Track lamports separately from rent.
export interface Pool {
  maker: Pubkey;
  vault: Pubkey;
  mint: Pubkey;
  reserve: u64;
  bump: u8;
}

export function seed(
  maker: Mut<Signer>,
  pool: Init<Pool>,
  source: Mut<TokenAccount>,
  vault: Mut<TokenAccount>,
  systemProgram: SystemProgram,
  tokenProgram: TokenProgram,
  liquidity: u64,
  tokens: u64,
): void {
  require(liquidity > 0n && tokens > 0n && source.owner === maker.key, "Invalid liquidity");
  pool.bump = pool.create(maker, ["pool", maker.key, source.mint]);
  require(vault.mint === source.mint && vault.owner === pool.key && vault.amount === 0n, "Wrong vault");
  require(vault.delegate === null && vault.closeAuthority === null, "Unsafe vault");
  pool.vault = vault.key;
  pool.maker = maker.key;
  pool.mint = source.mint;
  pool.reserve = liquidity;
  systemProgram.transfer(maker, pool, liquidity);
  tokenProgram.transfer(source, vault, maker, tokens);
}

export function swap(
  trader: Mut<Signer>,
  pool: Mut<Pool>,
  vault: Mut<TokenAccount>,
  wallet: Mut<TokenAccount>,
  systemProgram: SystemProgram,
  tokenProgram: TokenProgram,
  amount: u64,
  minimum: u64,
  buy: boolean,
): void {
  require(amount > 0n && minimum > 0n, "Enter positive amounts");
  require(pool.vault === vault.key && wallet.owner === trader.key && wallet.mint === pool.mint, "Wrong swap accounts");
  const net = mulDiv(amount, 997n, 1000n);
  if (buy) {
    const output = mulDiv(vault.amount, net, pool.reserve + net);
    require(output >= minimum, "Output below minimum");
    systemProgram.transfer(trader, pool, amount);
    pool.reserve += amount;
    tokenProgram.transfer(vault, wallet, pool, output, ["pool", pool.maker, pool.mint, pool.bump]);
  } else {
    const payout = mulDiv(pool.reserve, net, vault.amount + net);
    require(payout >= minimum, "Output below minimum");
    tokenProgram.transfer(wallet, vault, trader, amount);
    pool.reserve -= payout;
    pool.lamports -= payout;
    trader.lamports += payout;
  }
}

export function exitPool(maker: Mut<Signer>, pool: Mut<Pool>, vault: Mut<TokenAccount>, destination: Mut<TokenAccount>, tokenProgram: TokenProgram): void {
  require(maker.key === pool.maker && vault.key === pool.vault && destination.owner === maker.key && destination.mint === pool.mint, "Check the LP and vault");
  tokenProgram.transfer(vault, destination, pool, vault.amount, ["pool", pool.maker, pool.mint, pool.bump]);
  tokenProgram.closeAccount(vault, maker, pool, ["pool", pool.maker, pool.mint, pool.bump]);
  close(pool, maker);
}
