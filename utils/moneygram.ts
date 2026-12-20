// Utilities for the MoneyGram Ramps session API
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import nacl from "tweetnacl";

const SESSION_TIMEOUT_MS = 15_000;
const MAX_SIGNATURE_AGE_MS = 5 * 60 * 1000;

export interface MoneygramSession {
  sessionToken: string;
  sessionId: string;
  widgetUrl: string;
}

/**
 * Raised when MoneyGram rejects a request or can't be reached. The message is
 * for server logs only.
 */
export class MoneygramApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneygramApiError";
    // Needed for `instanceof` because tsconfig targets es5.
    Object.setPrototypeOf(this, MoneygramApiError.prototype);
  }
}

/**
 * The key prefix decides the environment, so a sandbox key can never be sent
 * to production or the other way round.
 */
export function getMoneygramApiBase(secretKey: string): string {
  if (secretKey.startsWith("ramps_sk_sbox_")) {
    return "https://playground.xramps.moneygram.com/api";
  }
  if (secretKey.startsWith("ramps_sk_prod_")) {
    return "https://xramps.moneygram.com/api";
  }
  throw new Error("MONEYGRAM_SECRET_KEY is not a MoneyGram secret key");
}

/** The exact text the wallet signs to request a session. */
export function buildSessionMessage(
  walletAddress: string,
  timestamp: number
): string {
  return `Guava MoneyGram session\nwallet: ${walletAddress}\ntimestamp: ${timestamp}`;
}

/**
 * Check that the caller controls `walletAddress`.
 *
 * A session gives access to the wallet's saved MoneyGram KYC profile and
 * transactions, so knowing the (public) address must not be enough.
 */
export function verifySessionSignature(
  walletAddress: string,
  timestamp: number,
  signature: string
): boolean {
  if (Math.abs(Date.now() - timestamp) > MAX_SIGNATURE_AGE_MS) {
    return false;
  }

  try {
    return nacl.sign.detached.verify(
      new TextEncoder().encode(buildSessionMessage(walletAddress, timestamp)),
      bs58.decode(signature),
      new PublicKey(walletAddress).toBytes()
    );
  } catch {
    // Malformed address or signature
    return false;
  }
}

/**
 * Create a widget session for a wallet. Tokens last one hour and must not be
 * cached: request a new one each time the widget opens.
 */
export async function createMoneygramSession(
  walletAddress: string,
  secretKey: string
): Promise<MoneygramSession> {
  const url = `${getMoneygramApiBase(secretKey)}/v1/sessions`;

  let status: number;
  let data: any;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": secretKey },
      body: JSON.stringify({ walletAddress, chain: "solana" }),
      signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
    });
    status = response.status;
    data = await response.json().catch(() => null);
  } catch (error) {
    throw new MoneygramApiError(
      `Session request failed: ${error instanceof Error ? error.message : error}`
    );
  }

  if (status < 200 || status >= 300) {
    // e.g. { error: "Forbidden", message: "Partner is pending" }
    const reason = JSON.stringify({
      error: data?.error,
      message: data?.message ?? data?.Message,
    });
    throw new MoneygramApiError(
      `Session request rejected with ${status}: ${reason}`
    );
  }

  const { sessionToken, sessionId, widgetUrl } = data ?? {};
  if (!sessionToken || !sessionId || !widgetUrl) {
    throw new MoneygramApiError("Session response is missing fields");
  }

  return { sessionToken, sessionId, widgetUrl };
}
