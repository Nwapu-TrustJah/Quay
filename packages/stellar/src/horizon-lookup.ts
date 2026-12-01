import { xdr } from "@stellar/stellar-sdk";
import type { AssetRef } from "@checkout/core";

/**
 * The narrow Horizon surface refund confirmation needs (issue #538), and the
 * real client behind it.
 *
 * It lives in `@checkout/stellar` — next to the other Horizon code, and in the
 * package that is allowed to import a chain SDK — so callers depend on a port
 * rather than on Horizon's JSON shapes. `apps/api/src/services/reconciliation.ts`
 * re-exports it for the report it already used it for.
 */

export interface HorizonTransaction {
  successful: boolean;
  memoType: string | null;
  /**
   * The transaction memo exactly as Horizon reports it: `MEMO_TEXT` arrives as
   * UTF-8 text, `MEMO_HASH` arrives as base64 of the 32-byte digest (the same
   * bytes `memo_bytes` carries), and `MEMO_ID` as a decimal string. Never
   * compare it to a stored memo without decoding: a hex digest and Horizon's
   * base64 of the same bytes are two encodings of one value.
   */
  memo: string | null;
  /**
   * The failure result code decoded from the transaction's `result_xdr`, such
   * as `tx_insufficient_fee`, or the failed operation's code, such as
   * `op_no_trust`. Horizon does not return a `result_code` field (only the
   * XDR), so a client that reads one sees every failure as the same nothing.
   * Null when the transaction succeeded or its XDR could not be decoded.
   */
  resultCode: string | null;
}

export interface HorizonPayment {
  from: string;
  /**
   * The G-address the payment credited, always. Horizon normalizes a payment
   * to a muxed account here, so `to` is the G-address even when `toMuxed` is
   * set (real testnet example: `to` = `GAI6RTDR…`, `to_muxed` = `MAI6RTDR…`).
   */
  to: string;
  amount: string;
  asset: AssetRef;
  /**
   * The M-address the payment was addressed to (`to_muxed`), when it went to a
   * muxed account. It is the `M…` form of `to` plus `toMuxedId`, not a
   * replacement for `to`.
   */
  toMuxed?: string | null;
  /** The muxed id (`to_muxed_id`, a decimal string) when `toMuxed` is set. */
  toMuxedId?: string | null;
}

/** Narrow Horizon read surface; stubbed in tests. */
export interface HorizonLookup {
  /** null when Horizon answers 404 (no such transaction). Throws on any other failure. */
  getTransaction(hash: string): Promise<HorizonTransaction | null>;
  getPayments(hash: string): Promise<HorizonPayment[]>;
}

const HASH_RE = /^[0-9a-f]{64}$/;

/**
 * Operation types whose XDR result names start with the operation's own name
 * (`paymentNoTrust`, `pathPaymentStrictReceiveUnderfunded`), which the
 * canonical code drops in favour of an `op_` prefix (`op_no_trust`).
 */
const OP_RESULT_FAMILIES = [
  "beginSponsoringFutureReserves",
  "endSponsoringFutureReserves",
  "pathPaymentStrictReceive",
  "pathPaymentStrictSend",
  "createPassiveSellOffer",
  "createClaimableBalance",
  "clawbackClaimableBalance",
  "liquidityPoolWithdraw",
  "liquidityPoolDeposit",
  "revokeSponsorship",
  "setTrustLineFlags",
  "invokeHostFunction",
  "extendFootprintTtl",
  "restoreFootprint",
  "manageSellOffer",
  "manageBuyOffer",
  "createAccount",
  "accountMerge",
  "allowTrust",
  "changeTrust",
  "bumpSequence",
  "manageData",
  "setOptions",
  "inflation",
  "payment",
  "clawback",
].sort((a, b) => b.length - a.length);

/** `txBadSeq` -> `tx_bad_seq`, `opBadAuth` -> `op_bad_auth`. */
function camelToSnake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/** The canonical code of one failed operation (`op_no_trust`), or null if it did not fail. */
function operationResultCode(result: xdr.OperationResult): string | null {
  // opBadAuth, opNoAccount and friends are operation-level failures that
  // carry no per-operation result.
  if (result.switch().name !== "opInner") return camelToSnake(result.switch().name);
  let inner: xdr.OperationResultTr;
  try {
    inner = result.tr();
  } catch {
    return null;
  }
  const code = (inner.value() as { switch(): { name: string } }).switch().name;
  if (code.endsWith("Success")) return null;
  const family = inner.switch().name;
  const rest = code.startsWith(family) && code.length > family.length ? code.slice(family.length) : code;
  return `op_${camelToSnake(rest)}`;
}

/**
 * Decodes a transaction's `result_xdr` into the code Horizon does not return.
 *
 * A `txFailed` says only that an operation failed; the operation's own result
 * code is what explains it (an unspendable source, a missing destination
 * account, a trustline that is gone), so that code wins when present.
 */
function decodeResultCode(resultXdr: string): string | null {
  let decoded: xdr.TransactionResult;
  try {
    decoded = xdr.TransactionResult.fromXDR(resultXdr, "base64");
  } catch {
    return null;
  }
  const outcome = decoded.result() as unknown as {
    switch(): { name: string };
    results(): xdr.OperationResult[];
  };
  const code = outcome.switch().name;
  if (code === "txSuccess" || code === "txFeeBumpInnerSuccess") return null;
  if (code !== "txFailed") return camelToSnake(code);
  for (const op of outcome.results()) {
    const opCode = operationResultCode(op);
    if (opCode) return opCode;
  }
  return "tx_failed";
}

/**
 * Horizon over plain `fetch`. Read-only.
 *
 * Errors carry the HTTP status only, never a response body: Horizon bodies can
 * hold account data, and an error message ends up in logs.
 */
export function createHorizonLookup(
  horizonUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): HorizonLookup {
  const base = horizonUrl.replace(/\/+$/, "");

  async function getJson(path: string): Promise<{ status: number; body: unknown }> {
    const res = await fetchImpl(`${base}${path}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return { status: 404, body: null };
    if (!res.ok) throw new Error(`Horizon answered HTTP ${res.status}`);
    return { status: res.status, body: await res.json() };
  }

  return {
    async getTransaction(hash) {
      if (!HASH_RE.test(hash)) throw new Error("refusing to query a malformed hash");
      const { status, body } = await getJson(`/transactions/${hash}`);
      if (status === 404) return null;
      const t = body as {
        successful?: boolean;
        memo_type?: string;
        memo?: string;
        result_xdr?: string;
      };
      const successful = t.successful === true;
      return {
        successful,
        memoType: t.memo_type && t.memo_type !== "none" ? t.memo_type : null,
        memo: typeof t.memo === "string" ? t.memo : null,
        // Horizon's transaction resource has no `result_code`: the outcome is
        // only in `result_xdr`.
        resultCode: successful
          ? null
          : typeof t.result_xdr === "string"
            ? decodeResultCode(t.result_xdr)
            : null,
      };
    },

    async getPayments(hash) {
      if (!HASH_RE.test(hash)) throw new Error("refusing to query a malformed hash");
      // `/payments`, not `/operations`: it already excludes operations that
      // move no money, and it is the endpoint refund confirmation reads.
      const { status, body } = await getJson(`/transactions/${hash}/payments?limit=200`);
      if (status === 404) return [];
      const records =
        (body as { _embedded?: { records?: Array<Record<string, unknown>> } })._embedded?.records ?? [];
      const out: HorizonPayment[] = [];
      for (const r of records) {
        if (r.type !== "payment") continue;
        if (typeof r.to !== "string" || typeof r.amount !== "string") continue;
        const payment: HorizonPayment = {
          from:
            typeof r.from === "string"
              ? r.from
              : typeof r.source_account === "string"
                ? r.source_account
                : "",
          to: r.to,
          amount: r.amount,
          asset:
            r.asset_type === "native"
              ? { code: "XLM", issuer: null }
              : {
                  code: typeof r.asset_code === "string" ? r.asset_code : "",
                  issuer: typeof r.asset_issuer === "string" ? r.asset_issuer : null,
                },
        };
        if (typeof r.to_muxed === "string") payment.toMuxed = r.to_muxed;
        if (r.to_muxed_id !== undefined && r.to_muxed_id !== null) {
          payment.toMuxedId = String(r.to_muxed_id);
        }
        out.push(payment);
      }
      return out;
    },
  };
}
