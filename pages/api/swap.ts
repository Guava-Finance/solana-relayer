import type { NextApiRequest, NextApiResponse } from "next";
import {
  clusterApiUrl,
  Connection,
  Keypair,
  PublicKey
} from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import base58 from "bs58";

import { createEncryptionMiddleware } from "../../utils/encrytption";
import { UnsafeInstructionError } from "../../utils/relayerGuard";
import { buildSwapTransaction, SwapError } from "../../utils/swapTransaction";
// import { validateSecurity, createSecurityErrorResponse, createEncryptedUnauthorizedResponse } from "../../utils/security";
// import { createRateLimiter, RateLimitConfigs } from "../../utils/rateLimiter";
// import { validateRedisBlacklist, addToRedisBlacklist } from "../../utils/redisBlacklist";
// import { createAdvancedSecurityMiddleware } from "../../utils/requestSigning";
// import { getCachedAtaFarmingAnalysis } from "../../utils/ataFarmingDetector";

type NetworkCongestion = 'low' | 'medium' | 'high' | 'extreme';

const PRIORITY_FEE_CONFIG = {
  LOW_CONGESTION: 5000,
  MEDIUM_CONGESTION: 25000,
  HIGH_CONGESTION: 75000,
  EXTREME_CONGESTION: 150000
};

const COMPUTE_UNIT_CONFIG = {
  DEFAULT_UNITS: 200000,
  TOKEN_TRANSFER_UNITS: 150000,
  COMPLEX_TX_UNITS: 400000,
};

const encryptionMiddleware = createEncryptionMiddleware(
  process.env.AES_ENCRYPTION_KEY || "default-key",
  process.env.AES_ENCRYPTION_IV || "default-iv-16b!!"
);
// const rateLimiter = createRateLimiter(RateLimitConfigs.TRANSACTION);
// const advancedSecurity = createAdvancedSecurityMiddleware();

const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

function truncateForLog(input: any, max: number = 2000): string {
  try {
    const str = typeof input === 'string' ? input : JSON.stringify(input);
    if (str.length > max) {
      return str.slice(0, max) + `... [truncated, total ${str.length} chars]`;
    }
    return str;
  } catch {
    return String(input);
  }
}

async function detectNetworkCongestion(connection: Connection): Promise<{
  level: NetworkCongestion;
  priorityFee: number;
  computeUnits: number;
}> {
  try {
    const perfSamples = await connection.getRecentPerformanceSamples(5);
    if (perfSamples.length === 0) {
      return {
        level: 'medium',
        priorityFee: PRIORITY_FEE_CONFIG.MEDIUM_CONGESTION,
        computeUnits: COMPUTE_UNIT_CONFIG.DEFAULT_UNITS
      };
    }

    let totalSlots = 0;
    let totalTransactions = 0;
    let totalSamplePeriod = 0;

    for (const sample of perfSamples) {
      totalSlots += sample.numSlots;
      totalTransactions += sample.numTransactions;
      totalSamplePeriod += sample.samplePeriodSecs;
    }

    const avgSlotTime = totalSamplePeriod / totalSlots;
    const avgTxPerSlot = totalTransactions / totalSlots;

    let suggestedPriorityFee = PRIORITY_FEE_CONFIG.LOW_CONGESTION;

    try {
      const recentFees = await connection.getRecentPrioritizationFees({
        lockedWritableAccounts: [new PublicKey("11111111111111111111111111111111")]
      });
      if (recentFees.length > 0) {
        const fees = recentFees.map(f => f.prioritizationFee).sort((a, b) => a - b);
        const p90 = Math.floor(fees.length * 0.9);
        const p95 = Math.floor(fees.length * 0.95);
        const aggressive = fees[p95] || fees[p90];
        suggestedPriorityFee = Math.max(aggressive, PRIORITY_FEE_CONFIG.LOW_CONGESTION);
      }
    } catch { }

    let level: NetworkCongestion;
    let fee: number;
    let units: number;

    if (avgSlotTime > 0.7 || avgTxPerSlot > 2500) {
      level = 'extreme';
      fee = Math.max(suggestedPriorityFee * 1.2, PRIORITY_FEE_CONFIG.EXTREME_CONGESTION);
      units = COMPUTE_UNIT_CONFIG.COMPLEX_TX_UNITS;
    } else if (avgSlotTime > 0.55 || avgTxPerSlot > 1800) {
      level = 'high';
      fee = Math.max(suggestedPriorityFee * 1.1, PRIORITY_FEE_CONFIG.HIGH_CONGESTION);
      units = COMPUTE_UNIT_CONFIG.DEFAULT_UNITS;
    } else if (avgSlotTime > 0.45 || avgTxPerSlot > 800) {
      level = 'medium';
      fee = Math.max(suggestedPriorityFee, PRIORITY_FEE_CONFIG.MEDIUM_CONGESTION);
      units = COMPUTE_UNIT_CONFIG.DEFAULT_UNITS;
    } else {
      level = 'low';
      fee = Math.max(suggestedPriorityFee, PRIORITY_FEE_CONFIG.LOW_CONGESTION);
      units = COMPUTE_UNIT_CONFIG.TOKEN_TRANSFER_UNITS;
    }

    fee = Math.min(fee, 1_000_000);

    return { level, priorityFee: fee, computeUnits: units };
  } catch {
    return {
      level: 'medium',
      priorityFee: PRIORITY_FEE_CONFIG.MEDIUM_CONGESTION,
      computeUnits: COMPUTE_UNIT_CONFIG.DEFAULT_UNITS
    };
  }
}

type Data =
  | {
    result: "success";
    message: {
      tx: string;
      destinationTokenAccount: string;
      priorityFee: number;
      networkCongestion: NetworkCongestion;
      // What the user repays the relayer for token accounts opened by the swap.
      ataRentDeductedUsdc: number;
      ataRentDeductedLamports: number;
    };
  }
  | {
    result: "error";
    message: string | { error: Error };
  };

export default async function handler(req: NextApiRequest, res: NextApiResponse<Data>) {
  try {
    if (req.method !== "POST") {
      return res.status(405).json({
        result: "error",
        message: "Method not allowed"
      });
    }

    console.log(`[SWAP] Request start - headers:`, req.headers);
    console.log(`[SWAP] Raw body (as received):`, truncateForLog(req.body));

    // Security validation - COMMENTED OUT
    // const securityValidation = validateSecurity(req);
    // if (!securityValidation.isValid) {
    //   console.log(`[SWAP] Security validation failed:`, securityValidation.error);
    //   return res.status(401).json(createSecurityErrorResponse(securityValidation.error!));
    // }

    let processedBody: any;
    try {
      processedBody = encryptionMiddleware.processRequest(req.body, req.headers);
      console.log(`[SWAP] Decrypted body:`, truncateForLog(processedBody));
    } catch (e) {
      console.log(`[SWAP] Decryption failed`);
      return res.status(400).json({
        result: "error",
        message: "Decryption failed"
      });
    }

    // Advanced security validation - COMMENTED OUT
    // const advancedSecurityValidation = await advancedSecurity.validateRequest(req, processedBody);
    // if (!advancedSecurityValidation.valid) {
    //   console.log(`[SWAP] Advanced security validation failed:`, advancedSecurityValidation.error);
    //   return res.status(401).json(createEncryptedUnauthorizedResponse());
    // }

    const { senderAddress, inputMint, amount } = processedBody;

    // Rate limiter - COMMENTED OUT
    // if (!(await rateLimiter.checkWithSender(req, res, senderAddress))) {
    //   console.log(`[SWAP] Rate limiter blocked request for sender: ${senderAddress}`);
    //   return;
    // }
    // console.log(`[SWAP] Rate limiter passed for sender: ${senderAddress}`);

    if (!senderAddress || typeof senderAddress !== "string") {
      return res.status(400).json({
        result: "error",
        message: "senderAddress is required"
      });
    }
    if (!inputMint || typeof inputMint !== "string") {
      return res.status(400).json({
        result: "error",
        message: "inputMint is required"
      });
    }
    if (amount === undefined || amount === null || !Number.isSafeInteger(Number(amount)) || Number(amount) <= 0) {
      return res.status(400).json({
        result: "error",
        message: "amount must be a positive integer (without decimals)"
      });
    }

    // Redis blacklist - COMMENTED OUT
    // const blacklist = await validateRedisBlacklist(senderAddress, senderAddress);
    // if (blacklist.blocked) {
    //   console.log(`[SWAP] Redis blacklist block:`, blacklist);
    //   return res.status(403).json({
    //     result: "error",
    //     message: `${blacklist.reason}`
    //   });
    // }
    // console.log(`[SWAP] Redis blacklist passed`);

    if (!process.env.WALLET) {
      return res.status(500).json({
        result: "error",
        message: "Relayer wallet not configured"
      });
    }
    const relayerWallet = Keypair.fromSecretKey(base58.decode(process.env.WALLET));
    console.log(`[SWAP] Relayer pubkey: ${relayerWallet.publicKey.toBase58()}`);

    const rpcEndpoint = process.env.ALCHEMY || clusterApiUrl("mainnet-beta");
    const connection = new Connection(rpcEndpoint, {
      commitment: "confirmed",
      confirmTransactionInitialTimeout: 60000
    });

    let sender: PublicKey;
    let inMint: PublicKey;
    try {
      sender = new PublicKey(senderAddress);
      inMint = new PublicKey(inputMint);
    } catch {
      return res.status(400).json(encryptionMiddleware.processResponse({
        result: "error",
        message: "Invalid public key format"
      }, req.headers));
    }
    // The relayer signs the swap, so as "sender" its own funds would be swapped.
    if (sender.equals(relayerWallet.publicKey)) {
      return res.status(400).json(encryptionMiddleware.processResponse({
        result: "error",
        message: "senderAddress is not allowed"
      }, req.headers));
    }

    const senderUsdcAta = await getAssociatedTokenAddress(USDC_MINT, sender, true);

    const congestion = await detectNetworkCongestion(connection);
    console.log(`[SWAP] Congestion level=${congestion.level}, priorityFee=${congestion.priorityFee}, computeUnits=${congestion.computeUnits}`);

    const swap = await buildSwapTransaction({
      connection,
      relayer: relayerWallet,
      sender,
      inputMint: inMint,
      usdcMint: USDC_MINT,
      amount: Number(amount),
      priorityLevel: congestion.level === 'low' ? 'medium' : congestion.level,
      maxPriorityFeeLamports: congestion.priorityFee
    });
    const txBase58 = base58.encode(swap.transaction.serialize());
    console.log(`[SWAP] Transaction signed by relayer, rent repaid: ${swap.rentUsdcRaw} raw USDC + ${swap.rentLamports} lamports`);

    const response = {
      result: "success" as const,
      message: {
        tx: txBase58,
        destinationTokenAccount: senderUsdcAta.toBase58(),
        priorityFee: congestion.priorityFee,
        networkCongestion: congestion.level,
        ataRentDeductedUsdc: swap.rentUsdcRaw / 1e6,
        ataRentDeductedLamports: swap.rentLamports
      }
    };
    console.log(`[SWAP] Success response:`, truncateForLog({ ...response, message: { ...response.message, tx: `[base58 ${response.message.tx.length} chars]` } }));

    return res.json(encryptionMiddleware.processResponse(response, req.headers));

  } catch (err: any) {
    if (err instanceof SwapError || err instanceof UnsafeInstructionError) {
      console.warn(`[SWAP] Not built: ${err.message}`);
      return res.status(err instanceof SwapError ? err.status : 500).json(
        encryptionMiddleware.processResponse({
          result: "error",
          message: err instanceof SwapError ? err.message : "Swap could not be built safely"
        }, req.headers)
      );
    }
    console.error(`[SWAP] Error:`, err);
    let msg = typeof err?.message === "string" ? err.message : "Internal error";
    if (msg.includes("insufficient funds")) {
      msg = "Relayer has insufficient funds to pay for fees";
    } else if (msg.includes("blockhash not found")) {
      msg = "Transaction expired due to network congestion. Please retry.";
    }
    return res.status(500).json({
      result: "error",
      message: msg
    });
  }
}


