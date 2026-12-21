// x402: form a USDC payment for the backend's seller (e.g. Statem)
import type { NextApiRequest, NextApiResponse } from "next";
import { Connection } from "@solana/web3.js";
import { getRpcEndpoint } from "../../../utils/network";
import { buildPayment, checkTerms, hasApiKey, X402Error } from "../../../utils/x402";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  const fail = (status: number, error: string) => res.status(status).json({ error });

  try {
    if (req.method !== "POST") return fail(405, "Method not allowed");
    // Server to server only: the app never calls this.
    if (!hasApiKey(req.headers["x-api-key"])) return fail(401, "Unauthorized");

    const { payer, requirements, max_amount_atomic: max } = req.body || {};
    if (!Number.isSafeInteger(max) || max <= 0) {
      return fail(400, "max_amount_atomic must be a positive integer");
    }
    const terms = checkTerms(requirements, max);
    const payment = await buildPayment(new Connection(getRpcEndpoint(), "confirmed"), payer, terms);
    console.log(`[X402] Built a payment of ${terms.amountAtomic} to ${terms.payTo}`);
    return res.status(200).json(payment);
  } catch (error) {
    if (error instanceof X402Error) return fail(error.status, error.message);
    console.error(`[X402] Failed: ${(error as Error)?.name}`);
    return fail(500, "Internal server error");
  }
}
