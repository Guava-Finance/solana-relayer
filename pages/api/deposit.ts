import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  ComputeBudgetProgram,
  clusterApiUrl,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddress,
  createTransferInstruction,
  createAssociatedTokenAccountInstruction,
  getAccount,
  TokenAccountNotFoundError,
  TokenInvalidAccountOwnerError,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import base58 from "bs58";
import type { NextApiRequest, NextApiResponse } from "next";
import { createEncryptionMiddleware } from "../../utils/encrytption";
import { getAtaRent } from "../../utils/ataRent";
import { assertSafeDepositInstruction, UnsafeInstructionError } from "../../utils/relayerGuard";

interface InstructionKey {
  pubkey: string;
  isSigner: boolean;
  isWritable: boolean;
}

interface RawInstruction {
  keys: InstructionKey[];
  programId: string;
  data: string;
}

interface StepItem {
  status: string;
  data: {
    instructions: RawInstruction[];
  };
  check?: {
    endpoint: string;
    method: string;
  };
}

export interface Step {
  id: string;
  action?: string;
  description?: string;
  kind?: string;
  items: StepItem[];
  requestId?: string;
  depositAddress?: string;
}

interface DepositRequest {
  steps: Step[];
  sender_wallet_address: string;
  // Total USDC amount (raw, 6 decimals) being deposited — used as the base for
  // the spend & save calculation.
  transaction_amount?: number;
  transaction_fee?: number;
  transaction_fee_address?: string;
  // Spend & Save: when both are set, the relayer carves this percentage of
  // `transaction_amount` and routes it to the savings wallet in the same
  // transaction. Mirrors the rules on /api/tx.
  spend_n_save_wallet?: string;
  spend_n_save_percentage?: number;
}

interface DepositResponse {
  result: "success" | "error";
  message:
    | {
        tx: string;
        signatures: ({ key: string; signature: string | null } | null)[];
        priorityFee?: number;
        networkCongestion?: string;
        estimatedTotalCost?: number;
        ataCreationCost?: number;
        ataCreationCount?: number;
        ataCreationCostInUsdc?: number;
        senderPaysAtaCreation?: boolean;
        spendNSaveAmountUsdc?: number;
        spendNSaveAmountRaw?: number;
        spendNSaveBaseAmountRaw?: number;
        // True when spend & save was requested but dropped because the wallet
        // could not cover the deposit + fee on top of it.
        spendNSaveDropped?: boolean;
      }
    | string;
}

const encryptionMiddleware = createEncryptionMiddleware(
  process.env.AES_ENCRYPTION_KEY || 'default-key',
  process.env.AES_ENCRYPTION_IV || 'default-iv-16b!!'
);

function hexToBytes(hex: string): Uint8Array {
  const cleanHex = hex.startsWith("0x") ? hex.slice(2) : hex;
  const bytes = new Uint8Array(cleanHex.length / 2);
  for (let i = 0; i < cleanHex.length; i += 2) {
    bytes[i / 2] = parseInt(cleanHex.substring(i, i + 2), 16);
  }
  return bytes;
}

// SPL Token instruction discriminators; both carry the amount as a u64 LE at
// byte offset 1, and both take the source account as their first key.
const SPL_TRANSFER = 3;
const SPL_TRANSFER_CHECKED = 12;

/**
 * USDC (raw units) the Relay.link steps already pull out of [senderUsdcAta].
 *
 * The deposit amount isn't in the request body: it lives inside the
 * instructions Relay handed us, and it is larger than `transaction_amount`
 * because it carries Relay's bridging fee. Anything that isn't an SPL transfer
 * spending the sender's USDC account (memos, compute budget, other programs)
 * is ignored.
 */
export function sumSenderTransfers(steps: Step[], senderUsdcAta: PublicKey): number {
  const tokenPrograms = [TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()];
  const source = senderUsdcAta.toBase58();
  let total = 0;

  for (const step of steps) {
    if (!step.items || !Array.isArray(step.items)) continue;

    for (const item of step.items) {
      if (!item.data || !Array.isArray(item.data.instructions)) continue;

      for (const rawIx of item.data.instructions) {
        if (!rawIx.programId || !rawIx.keys || !rawIx.data) continue;
        if (!tokenPrograms.includes(rawIx.programId)) continue;
        if (rawIx.keys[0]?.pubkey !== source) continue;

        const data = hexToBytes(rawIx.data);
        if (data.length < 9) continue;
        if (data[0] !== SPL_TRANSFER && data[0] !== SPL_TRANSFER_CHECKED) continue;

        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        total += Number(view.getBigUint64(1, true));
      }
    }
  }

  return total;
}

function buildTransactionInstruction(raw: RawInstruction): TransactionInstruction {
  const keys = raw.keys.map((k) => ({
    pubkey: new PublicKey(k.pubkey),
    isSigner: k.isSigner,
    isWritable: k.isWritable,
  }));

  return new TransactionInstruction({
    keys,
    programId: new PublicKey(raw.programId),
    data: Buffer.from(hexToBytes(raw.data)),
  });
}

async function depositHandler(
  req: NextApiRequest,
  res: NextApiResponse<DepositResponse>
) {
  console.log(`[API] /api/deposit - Request started - Method: ${req.method}`);

  try {
    if (req.method !== "POST") {
      return res.status(405).json({
        result: "error",
        message: "Method not allowed",
      });
    }

    // The steps payload contains Solana instruction data (base58 pubkeys, hex data)
    // that must be preserved byte-for-byte. The recursive field-by-field decryption
    // in processRequest corrupts these values (e.g. parseDecryptedValue turns
    // the system program "111...1" into a JS number). So we use the raw body
    // directly and only encrypt the response.
    const body: DepositRequest = req.body;
    console.log(`[API] /api/deposit - Using raw request body (steps data must not be recursively decrypted)`);

    if (!body.steps || !Array.isArray(body.steps) || body.steps.length === 0) {
      return res.status(400).json(encryptionMiddleware.processResponse({
        result: "error",
        message: "steps is required and must be a non-empty array",
      }, req.headers));
    }

    if (!body.sender_wallet_address) {
      return res.status(400).json(encryptionMiddleware.processResponse({
        result: "error",
        message: "sender_wallet_address is required",
      }, req.headers));
    }

    let senderPubkey: PublicKey;
    try {
      senderPubkey = new PublicKey(body.sender_wallet_address);
    } catch {
      return res.status(400).json(encryptionMiddleware.processResponse({
        result: "error",
        message: "sender_wallet_address is not a valid Solana public key",
      }, req.headers));
    }

    const transactionFee = body.transaction_fee ?? 0;

    let feeDestPubkey: PublicKey | null = null;
    if (transactionFee > 0) {
      if (!body.transaction_fee_address) {
        return res.status(400).json(encryptionMiddleware.processResponse({
          result: "error",
          message: "transaction_fee_address is required when transaction_fee > 0",
        }, req.headers));
      }
      try {
        feeDestPubkey = new PublicKey(body.transaction_fee_address);
      } catch {
        return res.status(400).json(encryptionMiddleware.processResponse({
          result: "error",
          message: "transaction_fee_address is not a valid Solana public key",
        }, req.headers));
      }
    }

    // ── Spend & Save validation (optional) ──────────────────────────────────
    // Both fields must be provided together; the percentage carves an extra
    // transfer out of the deposit amount (read from `steps`) and routes it to
    // the savings wallet. Same rules as /api/tx.
    const hasSpendNSave =
      (body.spend_n_save_wallet !== undefined && body.spend_n_save_wallet !== null) ||
      (body.spend_n_save_percentage !== undefined && body.spend_n_save_percentage !== null);
    let spendNSavePercentage = 0;
    let spendNSaveWallet: PublicKey | null = null;
    if (hasSpendNSave) {
      if (!body.spend_n_save_wallet || typeof body.spend_n_save_wallet !== "string") {
        return res.status(400).json(encryptionMiddleware.processResponse({
          result: "error",
          message: "spend_n_save_wallet is required and must be a string when spend & save is used",
        }, req.headers));
      }
      spendNSavePercentage =
        typeof body.spend_n_save_percentage === "string"
          ? parseFloat(body.spend_n_save_percentage)
          : (body.spend_n_save_percentage as number);
      if (
        typeof spendNSavePercentage !== "number" ||
        isNaN(spendNSavePercentage) ||
        spendNSavePercentage <= 0 ||
        spendNSavePercentage > 100
      ) {
        return res.status(400).json(encryptionMiddleware.processResponse({
          result: "error",
          message: "spend_n_save_percentage is required and must be a number between 0 and 100",
        }, req.headers));
      }
      try {
        spendNSaveWallet = new PublicKey(body.spend_n_save_wallet);
      } catch {
        return res.status(400).json(encryptionMiddleware.processResponse({
          result: "error",
          message: "spend_n_save_wallet is not a valid Solana public key",
        }, req.headers));
      }
    }

    if (!process.env.WALLET) {
      return res.status(500).json(encryptionMiddleware.processResponse({
        result: "error",
        message: "Server wallet not configured",
      }, req.headers));
    }

    let relayerWallet: Keypair;
    try {
      relayerWallet = Keypair.fromSecretKey(base58.decode(process.env.WALLET));
      console.log(
        `[API] /api/deposit - Relayer wallet loaded: ${relayerWallet.publicKey.toBase58()}`
      );
    } catch {
      return res.status(500).json(encryptionMiddleware.processResponse({
        result: "error",
        message: "Invalid relayer wallet configuration",
      }, req.headers));
    }

    // The relayer signs below, so as "sender" its own funds would be spent.
    if (senderPubkey.equals(relayerWallet.publicKey)) {
      return res.status(400).json(encryptionMiddleware.processResponse({
        result: "error",
        message: "sender_wallet_address is not allowed",
      }, req.headers));
    }

    const rpcEndpoint =
      process.env.ALCHEMY || clusterApiUrl("mainnet-beta");
    const connection = new Connection(rpcEndpoint, {
      commitment: "confirmed",
    });

    const instructions: TransactionInstruction[] = [];

    const priorityFee = 25_000;
    const computeUnits = 400_000;

    instructions.push(
      ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits })
    );
    instructions.push(
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFee })
    );

    for (const step of body.steps) {
      if (!step.items || !Array.isArray(step.items)) {
        continue;
      }

      for (const item of step.items) {
        if (
          !item.data ||
          !item.data.instructions ||
          !Array.isArray(item.data.instructions)
        ) {
          continue;
        }

        for (const rawIx of item.data.instructions) {
          if (!rawIx.keys || !rawIx.programId || !rawIx.data) {
            return res.status(400).json(encryptionMiddleware.processResponse({
              result: "error",
              message:
                "Each instruction must have keys, programId, and data fields",
            }, req.headers));
          }

          const ix = buildTransactionInstruction(rawIx);
          assertSafeDepositInstruction(ix, relayerWallet.publicKey, senderPubkey);
          instructions.push(ix);
        }
      }
    }

    if (instructions.length <= 2) {
      return res.status(400).json(encryptionMiddleware.processResponse({
        result: "error",
        message: "No valid instructions found in the provided steps",
      }, req.headers));
    }

    const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    let ataCreationCost = 0;
    let ataCreationCount = 0;
    // USDC the sender repays the relayer for opening token accounts.
    let ataRentChargedRaw = 0;
    let feeAtaCreated: PublicKey | null = null;
    const relayerUsdcAta = await getAssociatedTokenAddress(USDC_MINT, relayerWallet.publicKey, true);

    if (transactionFee > 0 && feeDestPubkey !== null) {
      const senderAta = await getAssociatedTokenAddress(USDC_MINT, senderPubkey);
      const feeDestAta = await getAssociatedTokenAddress(USDC_MINT, feeDestPubkey);

      // Check if the destination ATA exists; if not, prepend a create instruction
      let feeDestAtaExists = false;
      try {
        await getAccount(connection, feeDestAta);
        feeDestAtaExists = true;
      } catch (err) {
        if (
          err instanceof TokenAccountNotFoundError ||
          err instanceof TokenInvalidAccountOwnerError
        ) {
          feeDestAtaExists = false;
        } else {
          throw err;
        }
      }

      if (!feeDestAtaExists) {
        // The relayer fronts the rent and the sender repays it in USDC in the
        // same transaction, as on /api/tx.
        const rent = await getAtaRent(connection);
        instructions.push(
          createAssociatedTokenAccountInstruction(
            relayerWallet.publicKey,
            feeDestAta,
            feeDestPubkey,
            USDC_MINT
          ),
          createTransferInstruction(senderAta, relayerUsdcAta, senderPubkey, rent.usdcRaw)
        );
        feeAtaCreated = feeDestAta;
        ataRentChargedRaw += rent.usdcRaw;
        ataCreationCost += rent.lamports;
        ataCreationCount += 1;
        console.log(`[API] /api/deposit - Fee destination ATA does not exist, creating it (${rent.usdcRaw} raw USDC charged to sender)`);
      }

      const feeTransferIx = createTransferInstruction(
        senderAta,
        feeDestAta,
        senderPubkey,
        transactionFee
      );
      instructions.push(feeTransferIx);
      console.log(`[API] /api/deposit - Appended USDC fee transfer: ${transactionFee} units from ${senderPubkey.toBase58()} to ${feeDestPubkey.toBase58()}`);
    }

    // ── Spend & Save ─────────────────────────────────────────────────────────
    // Carve `spend_n_save_percentage` out of `transaction_amount` (raw USDC) and
    // transfer it to the savings wallet. If the savings ATA doesn't exist yet,
    // its rent comes out of the savings and goes back to the relayer.
    let spendNSaveBaseRaw = 0;
    let spendNSaveAmountRaw = 0;
    let spendNSaveDropped = false;
    if (hasSpendNSave && spendNSaveWallet !== null) {
      const senderUsdcAta = await getAssociatedTokenAddress(USDC_MINT, senderPubkey);
      spendNSaveBaseRaw =
        typeof body.transaction_amount === "string"
          ? parseFloat(body.transaction_amount)
          : (body.transaction_amount ?? 0);
      if (typeof spendNSaveBaseRaw !== "number" || isNaN(spendNSaveBaseRaw) || spendNSaveBaseRaw <= 0) {
        spendNSaveBaseRaw = 0;
      }
      spendNSaveAmountRaw = Math.floor((spendNSaveBaseRaw * spendNSavePercentage) / 100);
      console.log(`[API] /api/deposit - Spend & save base (transaction_amount): ${spendNSaveBaseRaw} | ${spendNSavePercentage}% = ${spendNSaveAmountRaw}`);

      // The savings transfer is added ON TOP of the deposit + fee, so a wallet
      // that can only cover deposit + fee makes the whole transaction fail in
      // simulation. Drop spend & save instead and let the payout through.
      // `transaction_amount` is a floor for the deposit: the Relay instructions
      // pull that plus Relay's bridging fee.
      if (spendNSaveAmountRaw > 0) {
        const depositRaw = Math.max(sumSenderTransfers(body.steps, senderUsdcAta), spendNSaveBaseRaw);
        const requiredRaw = depositRaw + transactionFee + ataRentChargedRaw + spendNSaveAmountRaw;

        let balanceRaw: number | null = null;
        try {
          const balance = await connection.getTokenAccountBalance(senderUsdcAta);
          balanceRaw = Number(balance.value.amount);
        } catch (err) {
          // Unreadable balance is not a reason to strip the user's savings.
          console.warn(`[API] /api/deposit - Could not read sender USDC balance, keeping spend & save:`, err);
        }

        if (balanceRaw !== null && balanceRaw < requiredRaw) {
          console.log(
            `[API] /api/deposit - Dropping spend & save: balance ${(balanceRaw / 1e6).toFixed(6)} USDC can't cover ` +
            `deposit ${(depositRaw / 1e6).toFixed(6)} + fee ${(transactionFee / 1e6).toFixed(6)} + savings ` +
            `${(spendNSaveAmountRaw / 1e6).toFixed(6)} (${(requiredRaw / 1e6).toFixed(6)} USDC)`
          );
          spendNSaveAmountRaw = 0;
          spendNSaveDropped = true;
        }
      }

      if (spendNSaveAmountRaw > 0) {
        const spendNSaveAta = await getAssociatedTokenAddress(USDC_MINT, spendNSaveWallet);

        // Already created above when fees and savings go to the same wallet.
        let spendNSaveAtaExists = feeAtaCreated?.equals(spendNSaveAta) ?? false;
        if (!spendNSaveAtaExists) {
          try {
            await getAccount(connection, spendNSaveAta);
            spendNSaveAtaExists = true;
          } catch (err) {
            if (
              !(err instanceof TokenAccountNotFoundError) &&
              !(err instanceof TokenInvalidAccountOwnerError)
            ) {
              throw err;
            }
          }
        }

        const savingsRent = spendNSaveAtaExists ? null : await getAtaRent(connection);
        const savingsRentRaw = savingsRent?.usdcRaw ?? 0;
        const netSavingsRaw = spendNSaveAmountRaw - savingsRentRaw;

        if (netSavingsRaw <= 0) {
          console.log(`[API] /api/deposit - Dropping spend & save: ${spendNSaveAmountRaw} raw USDC doesn't cover the savings ATA rent (${savingsRentRaw})`);
          spendNSaveAmountRaw = 0;
          spendNSaveDropped = true;
        } else {
          if (savingsRent) {
            instructions.push(
              createAssociatedTokenAccountInstruction(
                relayerWallet.publicKey,
                spendNSaveAta,
                spendNSaveWallet,
                USDC_MINT
              ),
              createTransferInstruction(senderUsdcAta, relayerUsdcAta, senderPubkey, savingsRentRaw)
            );
            ataRentChargedRaw += savingsRentRaw;
            ataCreationCost += savingsRent.lamports;
            ataCreationCount += 1;
            console.log(`[API] /api/deposit - Savings ATA does not exist, creating it (${savingsRentRaw} raw USDC taken from savings)`);
          }

          instructions.push(
            createTransferInstruction(senderUsdcAta, spendNSaveAta, senderPubkey, netSavingsRaw)
          );
          console.log(`[API] /api/deposit - Appended spend & save transfer: ${netSavingsRaw} units → ${spendNSaveWallet.toBase58()}`);
        }
      } else if (!spendNSaveDropped) {
        console.log(`[API] /api/deposit - Skipping spend & save: transaction_amount missing/invalid or computed savings is 0`);
      }
    }

    const transaction = new Transaction().add(...instructions);

    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash("finalized");
    transaction.recentBlockhash = blockhash;
    transaction.feePayer = relayerWallet.publicKey;

    console.log(
      `[API] /api/deposit - Transaction configured with ${instructions.length} instructions`
    );
    console.log(
      `[API] /api/deposit - Fee payer: ${relayerWallet.publicKey.toBase58()}`
    );
    console.log(`[API] /api/deposit - Blockhash: ${blockhash}`);
    console.log(
      `[API] /api/deposit - Last valid block height: ${lastValidBlockHeight}`
    );

    transaction.partialSign(relayerWallet);
    console.log(
      `[API] /api/deposit - Transaction partially signed by relayer`
    );

    const serializedTx = base58.encode(
      Uint8Array.from(
        transaction.serialize({ requireAllSignatures: false })
      )
    );

    const signatures = transaction.signatures.map((s) => ({
      key: s.publicKey.toBase58(),
      signature: s.signature
        ? base58.encode(Uint8Array.from(s.signature))
        : null,
    }));

    const baseFee = 5000;
    const priorityFeeCost = Math.ceil((priorityFee * computeUnits) / 1_000_000);
    const estimatedTotalCost = baseFee + priorityFeeCost + ataCreationCost;

    const ataCreationCostInUsdc = ataRentChargedRaw / 1e6;

    console.log(`[API] /api/deposit - Transaction created successfully`);
    console.log(`[API] /api/deposit - Priority fee: ${priorityFee} microlamports`);
    console.log(`[API] /api/deposit - Estimated cost: ${estimatedTotalCost} lamports`);

    return res.json(encryptionMiddleware.processResponse({
      result: "success",
      message: {
        tx: serializedTx,
        signatures,
        priorityFee,
        networkCongestion: "medium",
        estimatedTotalCost,
        ataCreationCost,
        ataCreationCount,
        ataCreationCostInUsdc,
        senderPaysAtaCreation: ataRentChargedRaw > 0,
        spendNSaveAmountUsdc: spendNSaveAmountRaw / 1e6,
        spendNSaveAmountRaw,
        spendNSaveBaseAmountRaw: spendNSaveBaseRaw,
        spendNSaveDropped,
      },
    }, req.headers));
  } catch (error) {
    if (error instanceof UnsafeInstructionError) {
      console.warn(`[API] /api/deposit - Refused to sign: ${error.message}`);
      return res.status(400).json(encryptionMiddleware.processResponse({
        result: "error",
        message: error.message,
      }, req.headers));
    }
    console.error(`[API] /api/deposit - Error:`, error);

    const errorMessage =
      error instanceof Error ? error.message : "Unknown error occurred";
    return res.status(500).json(encryptionMiddleware.processResponse({
      result: "error",
      message: errorMessage,
    }, req.headers));
  }
}

export default depositHandler;
