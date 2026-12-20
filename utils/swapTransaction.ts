import { createTransferInstruction, getAssociatedTokenAddress, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { getAtaRent, getAtaRentLamports } from "./ataRent";
import { checkSwapInstruction } from "./relayerGuard";

const JUPITER_SWAP_API = "https://lite-api.jup.ag/swap/v1";
const MAX_TX_BYTES = 1232;
const MAX_COMPUTE_UNITS = 1_400_000;
// Covers the repayment transfers added after Jupiter's own estimate.
const REPAYMENT_COMPUTE_UNITS = 12_000;
const SPL_CLOSE_ACCOUNT = 9;
// Smaller routes to fall back to when the transaction is too big to send.
const ROUTE_SIZES: (number | undefined)[] = [undefined, 40, 24];

/** A swap that can't be built, with a message that is safe to show the user. */
export class SwapError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "SwapError";
  }
}

interface JupiterInstruction {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
}

interface SwapParams {
  connection: Connection;
  relayer: Keypair;
  sender: PublicKey;
  inputMint: PublicKey;
  usdcMint: PublicKey;
  amount: number;
  priorityLevel: string;
  maxPriorityFeeLamports: number;
}

export interface BuiltSwap {
  transaction: VersionedTransaction;
  rentUsdcRaw: number;
  rentLamports: number;
}

const toInstruction = (ix: JupiterInstruction) =>
  new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.accounts.map((a) => ({ ...a, pubkey: new PublicKey(a.pubkey) })),
    data: Buffer.from(ix.data, "base64"),
  });

async function fetchJson(url: string, failure: string, init?: RequestInit) {
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    console.error(`[SWAP] Jupiter returned ${response.status}: ${body.slice(0, 500)}`);
    throw new SwapError(failure, 500);
  }
  return response.json();
}

/**
 * Builds a swap to USDC that the relayer pays the fees for, signed by the
 * relayer and waiting for the user's signature. Nothing is sent here.
 *
 * The relayer also fronts the rent for any token account the swap opens, and
 * the user repays it in the same transaction:
 * - accounts the swap closes again (wrapped SOL) refund their rent to the user
 *   in SOL, so the user passes that SOL back;
 * - accounts the user keeps (USDC) are repaid from the swapped USDC.
 */
export async function buildSwapTransaction(params: SwapParams): Promise<BuiltSwap> {
  for (const maxAccounts of ROUTE_SIZES) {
    const swap = await tryBuild(params, maxAccounts);
    if (swap) return swap;
    console.log(`[SWAP] Transaction too large with maxAccounts=${maxAccounts ?? "default"}`);
  }
  throw new SwapError("No swap route is small enough for this token. Please try again.", 500);
}

async function tryBuild(params: SwapParams, maxAccounts?: number): Promise<BuiltSwap | null> {
  const { connection, relayer, sender, inputMint, usdcMint, amount } = params;

  const query = new URLSearchParams({
    inputMint: inputMint.toBase58(),
    outputMint: usdcMint.toBase58(),
    amount: String(amount),
    swapMode: "ExactIn",
  });
  if (maxAccounts) query.set("maxAccounts", String(maxAccounts));
  const quote = await fetchJson(`${JUPITER_SWAP_API}/quote?${query}`, "Quote request failed");

  const built = await fetchJson(`${JUPITER_SWAP_API}/swap-instructions`, "Swap build failed", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      userPublicKey: sender.toBase58(),
      payer: relayer.publicKey.toBase58(),
      prioritizationFeeLamports: {
        priorityLevelWithMaxLamports: {
          priorityLevel: params.priorityLevel,
          maxLamports: params.maxPriorityFeeLamports,
        },
      },
      dynamicComputeUnitLimit: true,
      quoteResponse: quote,
    }),
  });
  if (!built.swapInstruction) throw new SwapError("Swap build failed", 500);

  const instructions = [
    ...(built.setupInstructions ?? []),
    ...(built.otherInstructions ?? []),
    built.swapInstruction,
    ...(built.cleanupInstruction ? [built.cleanupInstruction] : []),
  ].map(toInstruction);

  // Token accounts the relayer would pay for, skipping any that already exist.
  const funded = instructions
    .map((ix) => checkSwapInstruction(ix, relayer.publicKey, sender))
    .filter((ata): ata is PublicKey => ata !== null);
  const [[senderInfo, ...fundedInfos], walletMinimum] = await Promise.all([
    connection.getMultipleAccountsInfo([sender, ...funded]),
    // A wallet must hold either nothing or at least this much.
    connection.getMinimumBalanceForRentExemption(0),
  ]);
  const opened = funded.filter((_, i) => !fundedInfos[i]);

  const closedToSender = (ata: PublicKey) =>
    instructions.some(
      (ix) =>
        ix.programId.equals(TOKEN_PROGRAM_ID) &&
        ix.data[0] === SPL_CLOSE_ACCOUNT &&
        ix.keys[0].pubkey.equals(ata) &&
        ix.keys[1].pubkey.equals(sender)
    );

  const wrapped = instructions
    .filter((ix) => ix.programId.equals(SystemProgram.programId))
    // SystemProgram.transfer: u32 instruction index (2), then u64 lamports
    .filter((ix) => ix.data.length === 12 && ix.data.readUInt32LE(0) === 2)
    .reduce((sum, ix) => sum + Number(ix.data.readBigUInt64LE(4)), 0);
  const solLeft = (senderInfo?.lamports ?? 0) - wrapped;
  // With this much left over, Solana would reject the SOL repayment, so it is
  // taken in USDC instead and the user keeps the refunded SOL.
  const canRepayInSol = solLeft === 0 || solLeft >= walletMinimum;

  const repayInSol = opened.filter((ata) => canRepayInSol && closedToSender(ata)).length;
  const repayInUsdc = opened.length - repayInSol;
  const [rentLamports, rentUsdcRaw] = await Promise.all([
    repayInSol > 0 ? getAtaRentLamports(connection).then((rent) => repayInSol * rent) : 0,
    repayInUsdc > 0 ? getAtaRent(connection).then((rent) => repayInUsdc * rent.usdcRaw) : 0,
  ]);

  if (rentLamports > 0) {
    instructions.push(
      SystemProgram.transfer({
        fromPubkey: sender,
        toPubkey: relayer.publicKey,
        lamports: rentLamports,
      })
    );
  }
  if (rentUsdcRaw > 0) {
    // The minimum output has to cover it, or the swap could fail on-chain.
    if (Number(quote.otherAmountThreshold) <= rentUsdcRaw) {
      throw new SwapError(
        `Amount too small: opening your USDC account costs ${(rentUsdcRaw / 1e6).toFixed(2)} USDC`,
        400
      );
    }
    instructions.push(
      createTransferInstruction(
        await getAssociatedTokenAddress(usdcMint, sender, true),
        await getAssociatedTokenAddress(usdcMint, relayer.publicKey, true),
        sender,
        rentUsdcRaw
      )
    );
  }

  const priceInstruction = (built.computeBudgetInstructions ?? [])
    .map(toInstruction)
    .filter((ix: TransactionInstruction) => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 3);
  const units = Math.min((built.computeUnitLimit || MAX_COMPUTE_UNITS) + REPAYMENT_COMPUTE_UNITS, MAX_COMPUTE_UNITS);

  const tableKeys: string[] = built.addressLookupTableAddresses ?? [];
  const tables = (
    await Promise.all(tableKeys.map((key) => connection.getAddressLookupTable(new PublicKey(key))))
  )
    .map((table) => table.value)
    .filter((table): table is AddressLookupTableAccount => table !== null);

  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const message = new TransactionMessage({
    payerKey: relayer.publicKey,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }), ...priceInstruction, ...instructions],
  }).compileToV0Message(tables);

  const transaction = new VersionedTransaction(message);
  try {
    if (transaction.serialize().length > MAX_TX_BYTES) return null;
  } catch (error) {
    // web3.js throws a RangeError when a message overflows its buffer.
    if (error instanceof RangeError) return null;
    throw error;
  }
  transaction.sign([relayer]);
  return { transaction, rentUsdcRaw, rentLamports };
}
