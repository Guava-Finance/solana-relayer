import { clusterApiUrl, PublicKey } from "@solana/web3.js";

/** Which Solana network this deployment runs on. */
export type SolanaNetwork = "mainnet" | "devnet";

/** Circle's USDC on each network: the default, and a check on the env value. */
const USDC_MINTS: Record<SolanaNetwork, string> = {
  mainnet: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  devnet: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
};

/** From SOLANA_NETWORK. Unset means mainnet; a typo must not pick a network. */
export function getSolanaNetwork(): SolanaNetwork {
  const value = (process.env.SOLANA_NETWORK || "mainnet").trim().toLowerCase();
  if (value === "mainnet" || value === "devnet") return value;
  throw new Error('SOLANA_NETWORK must be "mainnet" or "devnet"');
}

/** USDC_MINT_ADDRESS, or Circle's USDC on this network when it isn't set. */
export function getUsdcMint(): string {
  const network = getSolanaNetwork();
  const mint = process.env.USDC_MINT_ADDRESS?.trim();
  if (!mint) return USDC_MINTS[network];

  try {
    new PublicKey(mint);
  } catch {
    throw new Error("USDC_MINT_ADDRESS is not a valid Solana address");
  }
  const other = network === "devnet" ? "mainnet" : "devnet";
  if (mint === USDC_MINTS[other]) {
    throw new Error(`USDC_MINT_ADDRESS is ${other} USDC but SOLANA_NETWORK is ${network}`);
  }
  return mint;
}

/**
 * The RPC to use: ALCHEMY, or Solana's public one. Refuses an RPC whose host
 * names the other network, so a devnet deployment can never touch real money.
 */
export function getRpcEndpoint(): string {
  const network = getSolanaNetwork();
  const url = process.env.ALCHEMY?.trim();
  if (!url) return clusterApiUrl(network === "devnet" ? "devnet" : "mainnet-beta");

  const host = new URL(url).hostname.toLowerCase();
  const other = network === "devnet" ? "mainnet" : "devnet";
  if (host.includes(other)) {
    // Never include the URL: it carries the API key.
    throw new Error(`ALCHEMY is a ${other} RPC but SOLANA_NETWORK is ${network}`);
  }
  return url;
}
