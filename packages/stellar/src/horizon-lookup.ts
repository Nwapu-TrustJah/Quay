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
  /** Horizon's `memo_type`; null when it is "none". */
  memoType: string | null;
  /** As Horizon writes it: text as is, an id in decimal, a hash in base64. */
  memo: string | null;
  /** The exact bytes of a text memo, base64 (`memo_bytes`). */
  memoBytes?: string;
  /**
   * Why a failed transaction failed, in Horizon's result-code spelling, decoded
   * from `result_xdr` (a transaction record has no result-code field): the
   * failing operation's code ("op_underfunded"), else the transaction's
   * ("tx_bad_auth"). Null when it succeeded or the XDR cannot be read.
   */
  resultCode: string | null;
}

export interface HorizonPayment {
  from: string;
  /** Always the G-address, also when the payment went to a muxed account. */
  to: string;
  amount: string;
  asset: AssetRef;
  /** The M-address (`to_muxed`), only when a muxed account was paid. */
  toMuxed?: string;
  /** Its id (`to_muxed_id`), a uint64 as a string. */
  toMuxedId?: string;
}

/** Narrow Horizon read surface; stubbed in tests. */
export interface HorizonLookup {
  /** null when Horizon answers 404 (no such transaction). Throws on any other failure. */
  getTransaction(hash: string): Promise<HorizonTransaction | null>;
  getPayments(hash: string): Promise<HorizonPayment[]>;
}

/** What refund confirmation needs on top: how far this Horizon has read the ledger. */
export interface RefundHorizonLookup extends HorizonLookup {
  /** Close time (epoch ms) of the newest ledger Horizon has ingested. */
  latestLedgerClosedAt(): Promise<number>;
}

const HASH_RE = /^[0-9a-f]{64}$/;

/** "txBadSeq" -> "tx_bad_seq"; "paymentNoTrust" (prefix "payment") -> "op_no_trust". */
function resultName(name: string, prefix: string, replacement: string): string {
  const rest = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  return `${replacement}_${rest.replace(/[A-Z]/g, (c, i: number) => `${i > 0 ? "_" : ""}${c.toLowerCase()}`)}`;
}

/** The result code of a failed transaction, from its `result_xdr`. */
export function resultCodeFromXdr(resultXdr: string): string | null {
  try {
    let result: xdr.TransactionResultResult | xdr.InnerTransactionResultResult = xdr.TransactionResult.fromXDR(
      resultXdr,
      "base64",
    ).result();
    // A fee bump reports the real outcome on the transaction it wrapped.
    if (result.switch().name.startsWith("txFeeBumpInner")) {
      result = (result as xdr.TransactionResultResult).innerResultPair().result().result();
    }
    const code = result.switch().name;
    if (code === "txSuccess") return null;
    if (code === "txFailed") {
      for (const op of result.results()) {
        // A failure before the operation ran: opBadAuth, opNoAccount, ...
        if (op.switch().name !== "opInner") return resultName(op.switch().name, "op", "op");
        const type = op.tr().switch().name; // "payment", "pathPaymentStrictReceive", ...
        const outcome = (op.tr().value() as { switch(): { name: string } }).switch().name;
        if (!outcome.endsWith("Success")) return resultName(outcome, type, "op");
      }
    }
    return resultName(code, "tx", "tx");
  } catch {
    return null;
  }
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
): RefundHorizonLookup {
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
        memo_bytes?: string;
        result_xdr?: string;
      };
      const successful = t.successful === true;
      return {
        successful,
        memoType: t.memo_type && t.memo_type !== "none" ? t.memo_type : null,
        memo: typeof t.memo === "string" ? t.memo : null,
        ...(typeof t.memo_bytes === "string" ? { memoBytes: t.memo_bytes } : {}),
        resultCode: !successful && typeof t.result_xdr === "string" ? resultCodeFromXdr(t.result_xdr) : null,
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
        if (typeof r.to_muxed_id === "string") payment.toMuxedId = r.to_muxed_id;
        out.push(payment);
      }
      return out;
    },

    async latestLedgerClosedAt() {
      const { body } = await getJson("/ledgers?order=desc&limit=1");
      const closedAt = (body as { _embedded?: { records?: Array<{ closed_at?: string }> } } | null)?._embedded
        ?.records?.[0]?.closed_at;
      const ms = closedAt ? Date.parse(closedAt) : Number.NaN;
      if (!Number.isFinite(ms)) throw new Error("Horizon reported no ledger");
      return ms;
    },
  };
}
