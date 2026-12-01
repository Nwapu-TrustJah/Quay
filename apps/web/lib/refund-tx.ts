/**
 * What the dashboard checks before it asks the seller's wallet to sign a
 * refund (issue 5.44). The server builds the transaction; this decodes it and
 * compares it with what the seller was shown, so the wallet is only ever asked
 * to sign the payment on the screen.
 */

import { toStroops, type AssetRef, type RefundMemoType } from "@checkout/core";
import { NETWORK_PASSPHRASE } from "./wallet";

export interface ExpectedRefund {
  /** The seller's wallet. */
  source: string;
  /** The address shown to the seller, from the preflight. */
  destination: string;
  amount: string;
  asset: AssetRef;
  /** The memo the seller typed; null when they typed none. */
  memo: { value: string; type: RefundMemoType } | null;
}

/** Returns null when the transaction is the one shown, else what differs. */
export async function checkPreparedRefund(
  prepared: { xdr: string; networkPassphrase: string },
  expected: ExpectedRefund,
): Promise<string | null> {
  if (prepared.networkPassphrase !== NETWORK_PASSPHRASE) return "network";
  const { TransactionBuilder, Transaction } = await import("@stellar/stellar-sdk");
  try {
    const tx = TransactionBuilder.fromXDR(prepared.xdr, NETWORK_PASSPHRASE);
    if (!(tx instanceof Transaction)) return "transaction type";
    if (tx.source !== expected.source) return "source account";
    const [op, ...rest] = tx.operations;
    if (!op || rest.length > 0 || op.type !== "payment") return "operations";
    if (op.source !== undefined) return "source account";
    if (op.destination !== expected.destination) return "destination";
    const code = op.asset.isNative() ? "XLM" : op.asset.getCode();
    const issuer = op.asset.isNative() ? null : op.asset.getIssuer();
    if (code !== expected.asset.code || issuer !== expected.asset.issuer) return "asset";
    if (toStroops(op.amount) !== toStroops(expected.amount)) return "amount";

    const { type, value } = tx.memo;
    // A parsed memo is bytes for text and hash, and a decimal string for id.
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : (value as Uint8Array | null | undefined);
    const text = !bytes
      ? null
      : type === "hash"
        ? Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
        : new TextDecoder().decode(bytes);
    if (expected.memo === null) {
      // The server's own memo: `refund <reference>`.
      return type === "text" && text?.startsWith("refund ") ? null : "memo";
    }
    if (type !== expected.memo.type) return "memo";
    const wanted =
      expected.memo.type === "id"
        ? BigInt(expected.memo.value).toString()
        : expected.memo.type === "hash"
          ? expected.memo.value.toLowerCase()
          : expected.memo.value;
    return text === wanted ? null : "memo";
  } catch {
    return "transaction";
  }
}

const MAX_UINT64 = 18_446_744_073_709_551_615n;

/** What is wrong with a memo the seller typed, or null when Stellar can carry it. */
export function memoProblem(value: string, type: RefundMemoType): string | null {
  if (!value) return "Add the buyer's deposit memo.";
  if (type === "id") {
    return /^\d{1,20}$/.test(value) && BigInt(value) <= MAX_UINT64
      ? null
      : "A number memo (MEMO_ID) is digits only.";
  }
  if (type === "hash") {
    return /^[0-9a-fA-F]{64}$/.test(value) ? null : "A hash memo is 64 characters, 0-9 and a-f.";
  }
  return new TextEncoder().encode(value).length <= 28 ? null : "A text memo can be at most 28 bytes.";
}
