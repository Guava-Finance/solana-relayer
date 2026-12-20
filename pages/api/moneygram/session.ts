// MoneyGram: Create Widget Session
import type { NextApiRequest, NextApiResponse } from "next";
import { createEncryptionMiddleware } from "../../../utils/encrytption";
import {
  createMoneygramSession,
  MoneygramApiError,
  MoneygramSession,
  verifySessionSignature,
} from "../../../utils/moneygram";
import { createRateLimiter, RateLimitConfigs } from "../../../utils/rateLimiter";
import { createAdvancedSecurityMiddleware } from "../../../utils/requestSigning";
import { validateSecurity, createSecurityErrorResponse } from "../../../utils/security";

const encryptionMiddleware = createEncryptionMiddleware(
  process.env.AES_ENCRYPTION_KEY || "default-key",
  process.env.AES_ENCRYPTION_IV || "default-iv-16b!!"
);

const rateLimiter = createRateLimiter(RateLimitConfigs.READ_OPERATIONS);
const advancedSecurity = createAdvancedSecurityMiddleware();

type SessionResponse = {
  result: "success" | "error";
  message: MoneygramSession | { error: string };
};

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<SessionResponse>
) {
  // Never log the request or response here: they carry the session token.
  const send = (status: number, body: SessionResponse) =>
    res
      .status(status)
      .json(encryptionMiddleware.processResponse(body, req.headers));
  const fail = (status: number, error: string) =>
    send(status, { result: "error", message: { error } });

  res.setHeader("Cache-Control", "no-store");

  try {
    if (req.method !== "POST") {
      return fail(405, "Method not allowed");
    }

    const security = validateSecurity(req);
    if (!security.isValid) {
      console.log(`[MONEYGRAM-SESSION] Security validation failed: ${security.error}`);
      return res.status(401).json(createSecurityErrorResponse(security.error!));
    }

    const body = encryptionMiddleware.processRequest(req.body || {}, req.headers);

    const signing = await advancedSecurity.validateRequest(req, body);
    if (!signing.valid) {
      return res.status(401).json(createSecurityErrorResponse(signing.error!));
    }

    const { walletAddress, timestamp, signature } = body;

    if (!walletAddress || typeof walletAddress !== "string") {
      return fail(400, "Wallet address is required and must be a string");
    }
    if (typeof timestamp !== "number") {
      return fail(400, "Timestamp is required and must be a number");
    }
    if (!signature || typeof signature !== "string") {
      return fail(400, "Signature is required and must be a string");
    }

    if (!verifySessionSignature(walletAddress, timestamp, signature)) {
      console.log("[MONEYGRAM-SESSION] Wallet signature rejected");
      return fail(401, "Invalid or expired wallet signature");
    }

    // Own key: the limiter's counters are shared between endpoints, so using the
    // bare address would make opening the widget count against transfers.
    const limit = await rateLimiter.checkRateLimit(req, `moneygram:${walletAddress}`);
    if (!limit.allowed) {
      const retryAfter = Math.ceil(((limit.resetTime || 0) - Date.now()) / 1000);
      res.setHeader("Retry-After", retryAfter);
      return fail(429, "Too many requests. Please try again later.");
    }

    const secretKey = process.env.MONEYGRAM_SECRET_KEY;
    if (!secretKey) {
      console.error("[MONEYGRAM-SESSION] MONEYGRAM_SECRET_KEY not configured");
      return fail(500, "MoneyGram is not configured");
    }

    const session = await createMoneygramSession(walletAddress, secretKey);
    console.log(`[MONEYGRAM-SESSION] Session created: ${session.sessionId}`);

    return send(200, { result: "success", message: session });
  } catch (error) {
    if (error instanceof MoneygramApiError) {
      console.error(`[MONEYGRAM-SESSION] ${error.message}`);
      return fail(502, "MoneyGram is currently unavailable. Please try again.");
    }

    console.error("[MONEYGRAM-SESSION] Error:", error);
    return fail(500, "Internal server error");
  }
}
