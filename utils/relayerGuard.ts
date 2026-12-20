import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";

/**
 * The relayer signs every transaction it returns, and that signature covers
 * every instruction in it. Anything we did not build ourselves has to pass one
 * of these checks before the relayer signs.
 */

/** Relay.link's Solana deposit program. */
export const RELAY_DEPOSIT_PROGRAM_ID = new PublicKey(
  "99vQwtBwYtrqqD9YSXbdum3KBdxPAVxYTaQ3cfnJSrN2"
);
const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

const SPL_TRANSFER = 3;
const SPL_TRANSFER_CHECKED = 12;

/** An instruction the relayer refuses to sign. Maps to HTTP 400. */
export class UnsafeInstructionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeInstructionError";
  }
}

const mentions = (ix: TransactionInstruction, key: PublicKey) =>
  ix.programId.equals(key) || ix.keys.some((k) => k.pubkey.equals(key));

/**
 * Checks an instruction supplied by the caller of /api/deposit.
 *
 * - The relayer may not appear in it at all. Solana merges signer flags across
 *   the whole transaction, so even a non-signer mention would carry the
 *   relayer's authority into that instruction.
 * - The sender is the only account that may sign.
 * - Only Relay deposits, plain USDC-style transfers and memos are allowed.
 */
export function assertSafeDepositInstruction(
  ix: TransactionInstruction,
  relayer: PublicKey,
  sender: PublicKey
): void {
  if (mentions(ix, relayer)) {
    throw new UnsafeInstructionError("Instructions must not reference the relayer wallet");
  }
  if (ix.keys.some((k) => k.isSigner && !k.pubkey.equals(sender))) {
    throw new UnsafeInstructionError("Only the sender may sign deposit instructions");
  }

  if (ix.programId.equals(RELAY_DEPOSIT_PROGRAM_ID) || ix.programId.equals(MEMO_PROGRAM_ID)) {
    return;
  }

  if (ix.programId.equals(TOKEN_PROGRAM_ID)) {
    // transfer: [source, destination, owner]
    // transferChecked: [source, mint, destination, owner]
    const ownerIndex =
      ix.data[0] === SPL_TRANSFER ? 2 : ix.data[0] === SPL_TRANSFER_CHECKED ? 3 : -1;
    if (ownerIndex === -1) {
      throw new UnsafeInstructionError("Only token transfers are allowed in deposit instructions");
    }
    if (!ix.keys[ownerIndex]?.pubkey.equals(sender)) {
      throw new UnsafeInstructionError("Deposit transfers must be authorised by the sender");
    }
    return;
  }

  throw new UnsafeInstructionError(`Program not allowed in deposits: ${ix.programId.toBase58()}`);
}

/**
 * Checks an instruction built by Jupiter. The relayer may only appear as the
 * payer of a token account owned by [user].
 *
 * Returns the address of that token account, or null if the relayer is not
 * involved.
 */
export function checkSwapInstruction(
  ix: TransactionInstruction,
  relayer: PublicKey,
  user: PublicKey
): PublicKey | null {
  if (ix.keys.some((k) => k.isSigner && !k.pubkey.equals(user) && !k.pubkey.equals(relayer))) {
    throw new UnsafeInstructionError("Unexpected signer in swap instructions");
  }
  if (!mentions(ix, relayer)) return null;

  // createAssociatedTokenAccount(Idempotent): [payer, ata, owner, mint, ...]
  const isCreate = ix.data.length === 0 || ix.data[0] === 0 || ix.data[0] === 1;
  const relayerOnlyPays =
    ix.keys[0]?.pubkey.equals(relayer) &&
    !ix.keys.slice(1).some((k) => k.pubkey.equals(relayer));

  if (
    ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) &&
    isCreate &&
    relayerOnlyPays &&
    ix.keys[2]?.pubkey.equals(user)
  ) {
    return ix.keys[1].pubkey;
  }
  throw new UnsafeInstructionError("Swap instructions use the relayer wallet unexpectedly");
}
