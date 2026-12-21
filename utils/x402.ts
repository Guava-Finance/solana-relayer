// x402 "exact" payments on Solana: forms the USDC transfer for a wallet to sign.
//
// Called by the backend, which talks to the seller (e.g. Statem). The relayer
// never signs or sends the payment: the user's wallet signs it in the app, and
// the seller's payment service adds the fee payer's signature and submits it.
import crypto from "crypto";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  sendAndConfirmTransaction,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { getSolanaNetwork, getUsdcMint } from "./network";

const USDC_DECIMALS = 6;

/** `message` goes to the caller: no secrets in it. */
export class X402Error extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "X402Error";
    this.status = status;
    // Needed for `instanceof` because tsconfig targets es5.
    Object.setPrototypeOf(this, X402Error.prototype);
  }
}

export interface PaymentTerms {
  network: string;
  payTo: string;
  feePayer: string;
  amountAtomic: number;
}

function publicKey(value: unknown, name: string): PublicKey {
  try {
    if (typeof value === "string" && value.length <= 44) return new PublicKey(value);
  } catch {}
  throw new X402Error(400, `${name} is not a valid address`);
}

/**
 * Checks one `accepts` entry of a 402: this network, USDC, and no more than
 * `maxAmountAtomic`. Checking that `payTo` is the right seller is the caller's
 * job.
 */
export function checkTerms(requirements: any, maxAmountAtomic: number): PaymentTerms {
  const network = getSolanaNetwork() === "mainnet" ? "solana" : "solana-devnet";
  const amount = Number(requirements?.maxAmountRequired);

  if (requirements?.scheme !== "exact") throw new X402Error(400, "scheme must be exact");
  if (requirements.network !== network) throw new X402Error(400, `network must be ${network}`);
  if (requirements.asset !== getUsdcMint()) throw new X402Error(400, "asset must be USDC");
  if (requirements.extra?.decimals !== USDC_DECIMALS) {
    throw new X402Error(400, "extra.decimals must be 6");
  }
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new X402Error(400, "maxAmountRequired is not valid");
  }
  if (amount > maxAmountAtomic) {
    throw new X402Error(409, "maxAmountRequired is above max_amount_atomic");
  }
  return {
    network,
    payTo: publicKey(requirements.payTo, "payTo").toBase58(),
    feePayer: publicKey(requirements.extra?.feePayer, "extra.feePayer").toBase58(),
    amountAtomic: amount,
  };
}

/**
 * The receiver may have no USDC account on devnet. Open it once with the
 * relayer's SOL, so testers don't need any. Never on mainnet.
 */
async function openTestReceiver(connection: Connection, receiver: PublicKey, mint: PublicKey) {
  const secret = process.env.WALLET;
  if (!secret) throw new Error("WALLET not configured");
  const payer = Keypair.fromSecretKey(bs58.decode(secret));
  await sendAndConfirmTransaction(
    connection,
    new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(
        payer.publicKey,
        getAssociatedTokenAddressSync(mint, receiver, true),
        receiver,
        mint
      )
    ),
    [payer],
    { commitment: "confirmed" }
  );
  console.log("[X402] Opened the receiver's USDC account on devnet");
}

/**
 * The unsigned transfer, as x402 "exact" on Solana requires: version 0, the
 * seller's fee payer, compute limit, random compute price, TransferChecked.
 */
export async function buildPayment(connection: Connection, payerAddress: string, terms: PaymentTerms) {
  const payer = publicKey(payerAddress, "payer");
  if (!PublicKey.isOnCurve(payer.toBytes())) throw new X402Error(400, "payer is not a wallet");
  const receiver = new PublicKey(terms.payTo);
  const feePayer = new PublicKey(terms.feePayer);
  if (payer.equals(feePayer) || payer.equals(receiver)) {
    throw new X402Error(400, "payer can't be the fee payer or the receiver");
  }

  const mint = new PublicKey(getUsdcMint());
  const source = getAssociatedTokenAddressSync(mint, payer);
  const destination = getAssociatedTokenAddressSync(mint, receiver, true);
  const [sourceInfo, destinationInfo] = await connection.getMultipleAccountsInfo(
    [source, destination],
    "confirmed"
  );
  if (!sourceInfo) throw new X402Error(422, "payer has no USDC account");
  if (!destinationInfo) {
    if (getSolanaNetwork() === "mainnet") throw new X402Error(422, "payTo has no USDC account");
    try {
      await openTestReceiver(connection, receiver, mint);
    } catch (error) {
      console.error(`[X402] Could not open the receiver's USDC account: ${(error as Error)?.name}`);
      throw new X402Error(503, "payTo has no USDC account and the relayer couldn't open it (devnet SOL?)");
    }
  }

  const { context, value } = await connection.getLatestBlockhashAndContext("confirmed");
  const message = new TransactionMessage({
    payerKey: feePayer,
    recentBlockhash: value.blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 8_000 }),
      // Random, so two equal payments are never the same transaction.
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: crypto.randomInt(1, 10_001) }),
      createTransferCheckedInstruction(
        source,
        mint,
        destination,
        payer,
        terms.amountAtomic,
        USDC_DECIMALS
      ),
    ],
  }).compileToV0Message();

  return {
    transaction: Buffer.from(new VersionedTransaction(message).serialize()).toString("base64"),
    network: terms.network,
    amount_atomic: terms.amountAtomic,
    slot: context.slot,
    last_valid_block_height: value.lastValidBlockHeight,
  };
}

/** The X402_API_KEY check, in constant time. */
export function hasApiKey(given: unknown): boolean {
  const expected = process.env.X402_API_KEY || "";
  if (expected.length < 32 || typeof given !== "string") return false;
  const a = crypto.createHash("sha256").update(expected).digest();
  const b = crypto.createHash("sha256").update(given).digest();
  return crypto.timingSafeEqual(Uint8Array.from(a), Uint8Array.from(b));
}
