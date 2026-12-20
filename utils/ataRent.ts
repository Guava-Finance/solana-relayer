import { ACCOUNT_SIZE } from "@solana/spl-token";
import { Connection } from "@solana/web3.js";

const JUPITER_PRICE_API = "https://lite-api.jup.ag/price/v3";
const SOL_MINT_ADDRESS = "So11111111111111111111111111111111111111112";

const PRICE_TTL_MS = 60_000;

let cachedPrice: { value: number; expiresAt: number } | null = null;

export interface AtaRent {
  lamports: number;
  /** The same rent in raw USDC (6 decimals). */
  usdcRaw: number;
}

/** Current rent for a token account. Read live because Solana changes it. */
export const getAtaRentLamports = (connection: Connection) =>
  connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE);

/**
 * What one token account costs the relayer right now. Throws if the rent or the
 * SOL price is unavailable, so an account is never opened for free.
 */
export async function getAtaRent(connection: Connection): Promise<AtaRent> {
  const [lamports, price] = await Promise.all([
    getAtaRentLamports(connection),
    getSolPriceInUsdc(),
  ]);
  return { lamports, usdcRaw: Math.ceil((lamports / 1e9) * price * 1e6) };
}

// Cached briefly because Jupiter's free API rate-limits by IP.
async function getSolPriceInUsdc(): Promise<number> {
  if (cachedPrice && cachedPrice.expiresAt > Date.now()) return cachedPrice.value;

  const response = await fetch(`${JUPITER_PRICE_API}?ids=${SOL_MINT_ADDRESS}`);
  if (!response.ok) throw new Error(`Jupiter price API error: HTTP ${response.status}`);
  const data = await response.json();
  const price = Number(data?.[SOL_MINT_ADDRESS]?.usdPrice);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("Invalid SOL price returned from Jupiter");
  }
  cachedPrice = { value: price, expiresAt: Date.now() + PRICE_TTL_MS };
  return price;
}
