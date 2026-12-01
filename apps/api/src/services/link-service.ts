import {
  compareAmount,
  fromStroops,
  toStroops,
  assetEquals,
  CannotReceiveError,
  isPositiveAmount,
  type CannotReceiveReason,
  canTransition,
  isQuoteExpired,
  linkRefundSummary,
  QuoteExpiredError,
  normalizeAmount,
  refundableAmount,
  validateRefundAmount,
  OffRampJobNotFoundError,
  AnchorAuthRequiredError,
  OffRampDisabledError,
  OffRampRejectedError,
  NOOP_LOGGER,
  type AnchorCustomer,
  type AssetRef,
  type CashOutBody,
  type CreateLinkBody,
  type KycPort,
  type LinkRepository,
  type Logger,
  type MatchOutcome,
  type NormalizedPayment,
  type OffRampInitiation,
  type OffRampJob,
  type OffRampQuote,
  type OffRampPort,
  type OffRampStateRepository,
  type PaymentLink,
  type PaymentRequest,
  type OfframpRequirementTypes,
  type Refund,
  type RefundMemoType,
  type RefundRepository,
  type RailPort,
  type Seller,
  type SellerRepository,
  type WebhookRepository,
  type IndicativePrice,
  type OffRampTelemetryRepository,
  type OffRampTelemetryRow,
  type WithdrawTransfer,
} from "@checkout/core";
import {
  AnchorCapabilityError,
  AnchorConfigError,
  AnchorHttpError,
  Sep6ValidationError,
  anchorErrorSummary,
  anchorRejectionDetail,
  isAnchorRejection,
  truncateAnchorBody,
} from "@checkout/offramp";
import {
  isNotFound,
  isRetryable,
  muxedFor,
  quoteStrictReceive,
  priceImpactBps,
  filterByPriceImpact,
  resolveAsset,
  resolveRefundDestination,
  sendMaxFor,
  splitMuxed,
  type HorizonPayment,
  type HorizonTransaction,
  type RefundHorizonLookup,
  type PathQuote,
  type RefundDestination,
  type StellarConfig,
} from "@checkout/stellar";
import { Account, Asset, BASE_FEE, Horizon, Memo, Operation, StrKey, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { newId, newMuxedId, newReference } from "./ids";
import { WebhookSender } from "./webhook-sender";
import { AnchorHealthRegistry, type AnchorHealth, type AnchorHealthSnapshot } from "./anchor-health";
import { metrics, recordAnchorAuthRequired, type AnchorAuthRoute } from "../metrics";
import type { PiiAuditRecorder } from "./pii-audit";
import type { PathPaymentsConfig, PayOptions } from "../path-payments";

// Re-exported for callers that historically imported them from LinkService
// (issue 3.23 moved the implementation into ./anchor-health).
export { AnchorHealth, AnchorHealthRegistry } from "./anchor-health";
export type { AnchorHealthSnapshot, CircuitState, Sep10Probe, AnchorProbeConfig } from "./anchor-health";

type RefundDestinationResolution = RefundDestination;

type RefundPreflightReason = CannotReceiveReason | "memo_required";

export type RefundPreflightResult =
  | { ok: true; destination: string; memoRequired: boolean }
  | { ok: false; reason: RefundPreflightReason; message: string };

const refundPreflightMessages: Record<RefundPreflightReason, string> = {
  account_not_found: "The buyer's Stellar account no longer exists. Ask them for a valid refund address.",
  no_trustline: "The buyer's account can't hold this asset. Ask them to add the required trustline or provide another address.",
  trustline_not_authorized: "The buyer's trustline is not authorized. Ask them to resolve this with the asset issuer.",
  trustline_limit_exceeded: "The buyer's trustline lacks capacity for this refund. Ask them to increase the limit or provide another address.",
  memo_required: "The buyer's account requires a memo. Ask them for the correct deposit memo before sending the refund.",
};

function refundPreflightFailure(reason: RefundPreflightReason): RefundPreflightResult {
  return { ok: false, reason, message: refundPreflightMessages[reason] };
}

/** Horizon account slice refund preflight needs. `dataAttr` is `data_attr` (base64 values). */
export interface RefundAccountSnapshot {
  exists: boolean;
  dataAttr: Record<string, string>;
}

/**
 * SEP-29: `config.memo_required` = `"1"` means a payment to this account is
 * lost without a memo. Horizon stores the value base64-encoded; `"1"` and
 * `"0"` are also accepted already decoded.
 */
export function accountRequiresMemo(dataAttr: Record<string, string> | null | undefined): boolean {
  if (!dataAttr) return false;
  const raw = dataAttr["config.memo_required"];
  if (typeof raw !== "string" || raw.length === 0) return false;
  return decodeAccountDataValue(raw) === "1";
}

function decodeAccountDataValue(raw: string): string {
  if (raw === "1" || raw === "0") return raw;
  const decoded = Buffer.from(raw, "base64").toString("utf8");
  if (decoded === "1" || decoded === "0") return decoded;
  return raw;
}

/** How long an unsigned refund transaction can still be submitted, like the web's other wallet transactions. */
export const REFUND_TX_TIMEOUT_S = 300;

export interface PrepareRefundInput {
  /** `<txHash>:<operationId>` of the payment being refunded. */
  payment: string;
  amount: string;
  /** The buyer's deposit memo, when their account needs one. */
  memo?: string;
  memoType?: RefundMemoType;
}

export interface PreparedRefund {
  refundId: string;
  /** The unsigned transaction envelope, base64. The seller's wallet signs it. */
  xdr: string;
  networkPassphrase: string;
  /** ISO time after which the transaction can no longer be submitted. */
  expiresAt: string;
}

/**
 * The memo of a refund transaction: the buyer's own when they gave one, else
 * `refund <reference>` as text. Never the bare reference: that is what a
 * payment *to* the link carries, and a refund has to read as a refund in the
 * buyer's wallet history. References are 15 bytes, so the prefix fits in 28.
 *
 * `value` and `type` are what the refund row stores, so submit and confirmation
 * can compare the ledger against it. They are canonical: an id without leading
 * zeros, a hash as lowercase hex (Horizon reports hash memos in base64, and the
 * comparison converts that to hex).
 */
export function refundMemo(
  input: Pick<PrepareRefundInput, "memo" | "memoType">,
  reference: string,
): { memo: Memo; value: string; type: RefundMemoType } {
  if (input.memo === undefined) {
    if (input.memoType !== undefined) throw new HttpError(400, "invalid_memo");
    const value = `refund ${reference}`;
    return { memo: Memo.text(value), value, type: "text" };
  }
  const type = input.memoType ?? "text";
  try {
    if (type === "id") {
      const memo = Memo.id(input.memo);
      return { memo, value: BigInt(input.memo).toString(), type };
    }
    if (type === "hash") {
      const memo = Memo.hash(input.memo);
      return { memo, value: input.memo.toLowerCase(), type };
    }
    if (input.memo.length === 0 || input.memo === reference) throw new Error("not a refund memo");
    return { memo: Memo.text(input.memo), value: input.memo, type };
  } catch {
    throw new HttpError(400, "invalid_memo");
  }
}

/**
 * Whether a `prepared` refund's transaction can no longer be submitted. Its
 * time bounds are set from `createdAt`, so the row needs no expiry column.
 */
export function isPreparedRefundExpired(refund: Pick<Refund, "status" | "createdAt">, now: number): boolean {
  return refund.status === "prepared" && refund.createdAt + REFUND_TX_TIMEOUT_S * 1000 <= now;
}

/** `<txHash>:<operationId>` as the preflight query names a recorded payment. */
export function parseRefundPaymentKey(paymentKey: string): { txHash: string; operationId: string } | null {
  const colon = paymentKey.indexOf(":");
  if (colon <= 0 || colon === paymentKey.length - 1) return null;
  const txHash = paymentKey.slice(0, colon);
  const operationId = paymentKey.slice(colon + 1);
  if (!txHash || !operationId || txHash !== txHash.trim() || operationId !== operationId.trim()) return null;
  return { txHash, operationId };
}

/** Check a resolved destination after the caller verifies the payment and refund eligibility.
 * The payment's recorded payer is the base G-address, even for a muxed destination.
 *
 * `accountData` is the destination account's Horizon `data_attr`. `memoRequired`
 * is computed from that entry (and from a `needs_memo` resolution), not hardcoded.
 * A `needs_memo` resolution with no confirming entry is still the typed
 * `memo_required` failure: the seller has to supply a memo before anything is built.
 * When the entry itself is `"1"`, the destination can receive and the success
 * result carries `memoRequired: true`.
 */
export async function checkRefundReceivingCapability(
  rail: Pick<RailPort, "assertCanReceive">,
  payment: { payer: string },
  asset: AssetRef,
  amount: string,
  resolution: RefundDestinationResolution,
  accountData?: Record<string, string> | null,
): Promise<RefundPreflightResult> {
  if (amount !== amount.trim() || !isPositiveAmount(amount)) {
    throw new HttpError(400, "invalid_refund_amount");
  }
  if (resolution.kind === "account_gone") return refundPreflightFailure("account_not_found");

  try {
    await rail.assertCanReceive(payment.payer, asset, amount);
  } catch (error) {
    if (error instanceof CannotReceiveError) return refundPreflightFailure(error.reason);
    throw error;
  }

  const fromAccount = accountRequiresMemo(accountData);
  const memoRequired = resolution.kind === "needs_memo" || fromAccount;
  if (resolution.kind === "needs_memo" && !fromAccount) return refundPreflightFailure("memo_required");
  return { ok: true, destination: resolution.destination, memoRequired };
}

/**
 * Whether a Horizon payment went to the destination the refund names. Horizon
 * puts the G-address in `to` even for a muxed payment, and the id in
 * `to_muxed_id`, so both have to agree: the right account under another id (or
 * with none) is another customer of a custodian.
 */
function refundPaysDestination(refund: Refund, payment: HorizonPayment): boolean {
  return payment.to === refund.destination && (payment.toMuxedId ?? null) === refund.destinationMuxedId;
}

/**
 * Whether the transaction carries the memo the refund stored. The row holds the
 * canonical form (see `refundMemo`): text as is, an id as a decimal, a hash as
 * hex, while Horizon writes a hash memo in base64.
 */
function refundMemoMatches(refund: Refund, tx: HorizonTransaction): boolean {
  if (refund.memo === null) return true;
  if (tx.memoType !== refund.memoType) return false;
  if (refund.memoType === "text") {
    // `memo_bytes` is what is really on the ledger; `memo` is its rendering.
    return tx.memoBytes !== undefined
      ? Buffer.from(tx.memoBytes, "base64").equals(Buffer.from(refund.memo, "utf8"))
      : tx.memo === refund.memo;
  }
  if (tx.memo === null) return false;
  if (refund.memoType === "hash") return Buffer.from(tx.memo, "base64").toString("hex") === refund.memo.toLowerCase();
  return /^\d+$/.test(tx.memo) && /^\d+$/.test(refund.memo) && BigInt(tx.memo) === BigInt(refund.memo);
}

type RefundPaymentMismatch = "destination" | "asset" | "amount" | "memo";

/**
 * Compares a successful refund transaction with the refund it was prepared for
 * (issue 4.60). Returns null when the transaction pays the stored destination,
 * asset and amount, with the stored memo, else the first field that differs.
 * Amounts are compared in stroops, never as floats.
 */
function refundPaymentMismatch(
  refund: Refund,
  tx: HorizonTransaction,
  payments: readonly HorizonPayment[],
): RefundPaymentMismatch | null {
  const toDestination = payments.filter((p) => refundPaysDestination(refund, p));
  if (toDestination.length === 0) return "destination";

  const rightAsset = toDestination.filter((p) => assetEquals(p.asset, refund.asset));
  if (rightAsset.length === 0) return "asset";

  let want: bigint;
  try {
    want = toStroops(refund.amount);
  } catch {
    // A stored amount that is not a Stellar amount cannot match anything.
    return "amount";
  }
  const paid = rightAsset.some((p) => {
    try {
      return toStroops(p.amount) === want;
    } catch {
      return false;
    }
  });
  if (!paid) return "amount";

  return refundMemoMatches(refund, tx) ? null : "memo";
}

export interface SubmittedRefund {
  refund: Refund;
  txHash: string;
  /**
   * `submitted`: Horizon took it. `replayed`: this exact transaction was
   * already submitted. `unknown`: Horizon gave no definite answer, so it may
   * still reach the ledger; it must not be refunded again.
   */
  outcome: "submitted" | "replayed" | "unknown";
}

/** Result codes that do not prove the transaction can never apply. */
const INCONCLUSIVE_TX_CODES: ReadonlySet<string> = new Set([
  // The sequence number is used. This very transaction may be what used it.
  "tx_bad_seq",
  "tx_internal_error",
]);

/**
 * Horizon's result codes when it definitely rejected a submitted transaction,
 * else null. Only a 400 that carries result codes is an answer about the
 * transaction; a 504, a 503, a client timeout or a dropped connection are not,
 * and the transaction may still be applied after them.
 */
export function definiteRejection(err: unknown): { transaction: string; operations: string[] } | null {
  const response = (err as { response?: { status?: number; data?: unknown } } | undefined)?.response;
  if (response?.status !== 400) return null;
  const codes = (response.data as { extras?: { result_codes?: { transaction?: unknown; operations?: unknown } } })
    ?.extras?.result_codes;
  if (typeof codes?.transaction !== "string" || INCONCLUSIVE_TX_CODES.has(codes.transaction)) return null;
  return {
    transaction: codes.transaction,
    operations: Array.isArray(codes.operations) ? codes.operations.filter((c) => typeof c === "string") : [],
  };
}

/** The envelope the wallet handed back, refused when it is not a plain transaction. */
function parseSignedRefund(signedXdr: string, networkPassphrase: string): Transaction {
  let parsed: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    parsed = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  } catch {
    metrics.refundSubmissionsTotal.inc({ outcome: "invalid_xdr" });
    throw new HttpError(400, "malformed_xdr");
  }
  if (!(parsed instanceof Transaction)) {
    metrics.refundSubmissionsTotal.inc({ outcome: "invalid_xdr" });
    throw new HttpError(400, "fee_bump_not_supported");
  }
  return parsed;
}

/** For a refund that is no longer `prepared`: the same transaction again is not an error. */
function alreadyHandled(refund: Refund, hash: string): SubmittedRefund {
  if ((refund.status === "submitted" || refund.status === "confirmed") && refund.txHash === hash) {
    metrics.refundSubmissionsTotal.inc({ outcome: "replayed" });
    return { refund, txHash: hash, outcome: "replayed" };
  }
  if (refund.status === "failed" && refund.failureReason === "expired_unsigned") {
    metrics.refundSubmissionsTotal.inc({ outcome: "expired" });
    throw new HttpError(409, "refund_expired");
  }
  throw new HttpError(409, "refund_not_prepared", {
    status: refund.status,
    ...(refund.failureReason ? { failureReason: refund.failureReason } : {}),
  });
}

/** Throws unless `tx` is the transaction this refund was prepared as. */
function assertPreparedRefund(tx: Transaction, refund: Refund, sellerWallet: string): void {
  const refuse = (code: "invalid_operations" | "source_mismatch" | "transaction_mismatch", field: string): never => {
    metrics.refundSubmissionsTotal.inc({ outcome: "mismatch" });
    throw new HttpError(400, code, { field });
  };

  const [op, ...rest] = tx.operations;
  if (!op || rest.length > 0 || op.type !== "payment") return refuse("invalid_operations", "operations");
  // The money goes back out of the seller's wallet, and nothing about a refund
  // moves value out of any other account.
  if (op.source !== undefined && op.source !== tx.source) return refuse("source_mismatch", "operation source");
  if (tx.source !== sellerWallet) return refuse("source_mismatch", "source");

  const destination = refund.destinationMuxedId
    ? muxedFor(refund.destination, refund.destinationMuxedId)
    : refund.destination;
  if (op.destination !== destination) return refuse("transaction_mismatch", "destination");
  if (!assetEquals(assetRefOf(op.asset), refund.asset)) return refuse("transaction_mismatch", "asset");
  // Stroops, never strings: "1" and "1.0000000" are the same amount.
  if (toStroops(op.amount) !== toStroops(refund.amount)) return refuse("transaction_mismatch", "amount");
  if (!signedMemoMatches(tx.memo, refund.memo, refund.memoType)) return refuse("transaction_mismatch", "memo");
  if (tx.hash().toString("hex") !== refund.unsignedTxHash) return refuse("transaction_mismatch", "hash");
}

/** The stored memo in value and in type: a MEMO_ID "1" is not a MEMO_TEXT "1". */
function signedMemoMatches(memo: Memo, value: string | null, type: RefundMemoType | null): boolean {
  if (value === null || type === null) return memo.type === "none";
  if (memo.type !== type || memo.value === null || memo.value === undefined) return false;
  if (type === "hash") return Buffer.from(memo.value).toString("hex") === value;
  if (type === "text") return Buffer.from(memo.value).toString("utf8") === value;
  return String(memo.value) === value;
}

export interface LinkWithRequest {
  link: PaymentLink;
  request: PaymentRequest;
}

/** Per-call logger override — omit to fall back to the service's own ambient logger. */
export interface ServiceCallOptions {
  logger?: Logger;
  /** The inbound request's id, carried into PII audit rows written on its behalf. */
  requestId?: string;
}

/**
 * One anchor as the service sees it: the adapters to call and the domain its
 * circuit breaker is keyed by (issue 3.21).
 */
export interface AnchorRoute {
  domain: string;
  offramp: OffRampPort;
  kyc: KycPort;
}

/**
 * Picks the anchor for a piece of work. Present when a deployment can hold
 * several anchors (`OFFRAMP=testanchor|anchor`); absent, the service uses its
 * single `offramp` and `kyc` exactly as before.
 */
export interface AnchorRouter {
  /** The enabled anchor serving a payout currency, or null when none does. */
  forCurrency(targetCurrency: string): Promise<AnchorRoute | null>;
  /** The anchor that owns a stored job (`offramp_jobs.anchor`), or null when unknown. */
  forJob(anchorLabel: string): Promise<AnchorRoute | null>;
  /** The default anchor, for work that names no currency; null when none is enabled. */
  fallback(): Promise<AnchorRoute | null>;
}

/** `actor_id` of the audit row written when the cash-out KYC gate reads a seller's identity. */
export const CASH_OUT_GATE_ACTOR = "cash-out-gate";

export class LinkService {
  private readonly sender: WebhookSender;
  // Ephemeral: cash-out start time for the quote-to-settlement histogram. A
  // process restart mid-cash-out just loses that one latency sample — the
  // link's own status/offrampStatus fields remain the durable source of truth.
  private readonly cashOutStartedAt = new Map<string, number>();
  private readonly health: AnchorHealthRegistry;
  private readonly anchorDomain: string | undefined;
  /** Per-link last poll error (in-memory; survives only until restart). */
  private readonly lastPollErrorByLinkId = new Map<string, string>();
  /**
   * Per-link next-attempt-allowed timestamp. After a status() failure we
   * exponentially back off per job so a downed anchor isn't hammered by the
   * every-interval loop hitting the same failing job id over and over.
   * In-memory only — a follow-up PR adds `next_try_at` to the schema so this
   * survives restart.
   */
  private readonly nextPollAtByLinkId = new Map<string, number>();
  /** Jobs whose `cashout.transfer_required` event was already emitted by this process. */
  private readonly transferRequiredLogged = new Set<string>();
  /** Links with a cash-out poll in flight; see `pollCashOuts`. */
  private readonly pollingLinkIds = new Set<string>();
  /** Refunds with a confirmation poll in flight; see `pollRefunds`. */
  private readonly pollingRefundIds = new Set<string>();
  /**
   * How long a submitted refund may stay unknown to Horizon before it is
   * failed as `not_found_on_ledger` (issue #538). A transaction normally
   * appears within seconds; ten minutes of 404 means it never reached a
   * ledger, or was dropped before the ledger window closed.
   */
  static readonly REFUND_NOT_FOUND_TIMEOUT_MS = 10 * 60 * 1000;
  private static readonly POLL_BACKOFF_BASE_MS = 2_000;
  private static readonly POLL_BACKOFF_CAP_MS = 60_000;
  /**
   * How long a job may sit at the anchor-reported `incomplete` status before
   * the seller is assumed to have abandoned the anchor's window. Overridden
   * per instance via the `interactiveTimeoutMs` dep (wired to
   * OFFRAMP_INTERACTIVE_TIMEOUT_MS in services/container.ts).
   */
  static readonly DEFAULT_INTERACTIVE_TIMEOUT_MS = 3_600_000;
  private readonly consecutivePollErrorsByLinkId = new Map<string, number>();
  /**
   * Per-link "blocked until re-auth" marker (issue 4.16). Set when a poll hits
   * `AnchorAuthRequiredError`; cleared when the seller completes
   * `POST /seller/anchor-auth`. While set, `pollCashOuts()` skips the link
   * entirely instead of backing off and re-calling `status()` every minute.
   * The set only dedupes the log line and the gauge; the durable copy of the
   * state is `offramp_jobs.last_poll_reason = "anchor_auth_required"` (no new
   * column), and with `hasLiveAnchorSession` wired the skip is re-derived from
   * the live session on every tick, so a restart loses nothing.
   */
  private readonly anchorAuthBlockedLinkIds = new Set<string>();

  constructor(
    private readonly deps: {
      links: LinkRepository;
      sellers: SellerRepository;
      webhooks: WebhookRepository;
      rail: RailPort;
      offramp: OffRampPort;
      offrampState: OffRampStateRepository;
      kyc: KycPort;
      stellar: StellarConfig;
      /**
       * The operator's own Stellar wallet, as configured for this deployment.
       * Used only by the /health trustline preflight, which is a statement about
       * this instance's configuration — not about any tenant. Defaults to the
       * network's account-less state so test fixtures need not supply one.
       */
      operatorWallet?: string;
      telemetry: OffRampTelemetryRepository;
      /**
       * Optional anchor health probe(s). Accepts a bare `AnchorHealth` (single
       * anchor) or an `AnchorHealthRegistry` keyed by home domain (issue 3.23).
       * When omitted every anchor reads as available, so existing test fixtures
       * stay lightweight.
       */
      health?: AnchorHealth | AnchorHealthRegistry;
      /**
       * The anchor this deployment cashes out through. Used to select the right
       * breaker from `health`; omitted means "the only/first anchor".
       */
      anchorDomain?: string;
      /**
       * Several-anchor routing (issue 3.21). When set, cash-outs go to the anchor
       * serving the payout currency and polls to the anchor that owns the job;
       * `offramp`, `kyc` and `anchorDomain` are then only the fallback.
       */
      anchors?: AnchorRouter;
      // "memo" (default) or "muxed" — see packages/stellar/src/stellar-rail.ts.
      correlation: "memo" | "muxed";
      /** Optional SSRF guard override, threaded into WebhookSender. Tests inject
       *  a permissive one so they do not depend on live DNS resolution. */
      webhookGuard?: (url: string) => Promise<{ ok: true } | { ok: false; reason: string }>;
      /**
       * abandonment timeout for anchor-interactive jobs (issue 5.20). A job
       * the anchor still reports as `incomplete` past this age is failed with
       * reason `interactive_abandoned`. Defaults to
       * DEFAULT_INTERACTIVE_TIMEOUT_MS (1 hour).
       */
      interactiveTimeoutMs?: number;
      /**
       * Whether the seller has a live anchor session (issue 4.16). Lets the
       * poller skip a job whose `status()` call would only throw
       * `AnchorAuthRequiredError`. Injected so LinkService stays independent
       * of the offramp package; omitted when no anchor session store exists.
       */
      hasLiveAnchorSession?: (customer: AnchorCustomer, anchorLabel?: string) => boolean | Promise<boolean>;
      /** Ambient logger, used whenever a call site doesn't pass its own via ServiceCallOptions. */
      logger?: Logger;
      /** Audit log for system reads of seller identity (the cash-out KYC gate). Omitted = not audited. */
      piiAudit?: PiiAuditRecorder;
      /**
       * Paying a link with another asset (issues 8.30, 4.64). Omitted, or with
       * `enabled` false, the feature is off and `getPayOptions` answers 501.
       */
      pathPayments?: PathPaymentsConfig;
      /**
       * Buyer's Horizon account for refund preflight. Tests inject this.
       * Omitted, the service loads it from Horizon. TODO(2.14): drop this once
       * `resolveRefundDestination` takes the account itself.
       */
      loadRefundAccount?: (accountId: string) => Promise<RefundAccountSnapshot>;
      /** Refunds against a link's payments (issues 4.58–4.62). Without it the
       *  refund methods answer 501 and there is nothing to confirm. */
      refunds?: RefundRepository;
      /** Horizon reads for confirming submitted refunds (issue #538). */
      horizon?: RefundHorizonLookup;
      /**
       * The seller wallet's current sequence number, for the refund transaction
       * (issue 4.59). Tests inject this. Omitted, the service loads it from Horizon.
       */
      loadAccountSequence?: (accountId: string) => Promise<string>;
    },
  ) {
    this.deps.logger = this.deps.logger ?? NOOP_LOGGER;
    this.sender = new WebhookSender(deps.webhooks, { guard: deps.webhookGuard, logger: this.deps.logger });
    this.health =
      deps.health instanceof AnchorHealthRegistry
        ? deps.health
        : new AnchorHealthRegistry(
            deps.health ? [{ domain: deps.health.domain, health: deps.health }] : [],
          );
    this.anchorDomain = deps.anchorDomain;
  }

  /** Undelivered rows in the durable webhook queue. Since the queue landed this
   *  is a real backlog depth rather than a count of in-process HTTP calls, which
   *  is what the `webhook_deliveries_in_flight` gauge was always meant to mean. */
  webhookQueueDepth(): Promise<number> {
    return this.deps.webhooks.countPending();
  }

  private buildRequest(link: PaymentLink): PaymentRequest {
    return this.deps.rail.buildRequest({
      destination: link.destination,
      amount: link.amount,
      asset: link.asset,
      reference: link.reference,
      muxedId: link.muxedId,
      message: link.title,
    });
  }

  async createLink(sellerId: string, body: CreateLinkBody, opts: ServiceCallOptions = {}): Promise<LinkWithRequest> {
    const log = opts.logger ?? this.deps.logger!;
    const seller = await this.deps.sellers.findById(sellerId);
    if (!seller) throw new HttpError(404, "seller_not_found");
    const asset = resolveAsset(body.assetCode, this.deps.stellar);
    const expiresAt = body.expiresInMinutes
      ? Date.now() + body.expiresInMinutes * 60_000
      : null;

    // Universal receive-preflight (issue #9): every link, not just muxed ones.
    // Runs first, verifies headroom for the link amount, and carries the richer 422 payload.
    try {
      await this.deps.rail.assertCanReceive(seller.wallet, asset, body.amount);
    } catch (err) {
      if (err instanceof CannotReceiveError) {
        throw new HttpError(422, "destination_cannot_receive", {
          message: err.message,
          reason: err.reason,
          asset,
          ...(err.trustlineUri ? { trustlineUri: err.trustlineUri } : {}),
        });
      }
      throw err;
    }

    let muxedId: string | null = null;
    if (this.deps.correlation === "muxed") {
      muxedId = newMuxedId();
    }

    const link = await this.deps.links.create({
      id: newId("lnk"),
      reference: newReference(),
      sellerId: seller.id,
      destination: seller.wallet,
      muxedId,
      title: body.title,
      amount: normalizeAmount(body.amount),
      asset,
      expiresAt,
      isDemo: body.isDemo ?? false,
    });
    metrics.linkStatusTransitionsTotal.inc({ to: link.status });
    await this.deps.sellers.touchLastActive?.(seller.id);

    log.info(
      {
        event: "link.created",
        linkId: link.id,
        reference: link.reference,
        sellerId: link.sellerId,
        destination: link.destination,
        amount: link.amount,
        assetCode: link.asset.code,
        assetIssuer: link.asset.issuer,
        expiresAt: link.expiresAt,
      },
      "link created",
    );

    return { link, request: this.buildRequest(link) };
  }

  /**
   * Re-checks the operator wallet's USDC trustline (bypassing the preflight
   * cache is unnecessary — a 60s-stale "ok" or "revoked" is fine for a health
   * check).
   *
   * This checks the wallet this deployment is configured with, which is the
   * same one `/health` reports as `sellerWallet`. It deliberately does not read
   * a seller from the database: with more than one tenant there is no single
   * "the seller" to check, and health is a property of the instance.
   */
  async checkSellerUsdcTrustline(): Promise<
    { ok: true } | { ok: false; reason: string; message: string; trustlineUri?: string }
  > {
    const wallet = this.deps.operatorWallet;
    if (!wallet) {
      return { ok: false, reason: "not_configured", message: "no operator wallet configured for this instance" };
    }
    const asset = resolveAsset("USDC", this.deps.stellar);
    try {
      await this.deps.rail.assertCanReceive(wallet, asset);
      return { ok: true };
    } catch (err) {
      if (err instanceof CannotReceiveError) {
        return { ok: false, reason: err.reason, message: err.message, trustlineUri: err.trustlineUri };
      }
      throw err;
    }
  }

  async listLinks(sellerId: string): Promise<PaymentLink[]> {
    return this.deps.links.listBySeller(sellerId);
  }

  async getLink(id: string, _opts: ServiceCallOptions = {}): Promise<LinkWithRequest | null> {
    const link = await this.deps.links.findById(id);
    if (!link) return null;
    return { link, request: this.buildRequest(link) };
  }

  /**
   * Raw upstream status for a link's off-ramp job (issue 5.20), sourced from
   * `offramp_jobs.external_status` — e.g. SEP-24 `incomplete`, which the
   * mapped `offrampStatus` deliberately collapses to `pending`. Null when the
   * link has no job or the job row carries no upstream status.
   */
  async getOffRampExternalStatus(link: PaymentLink): Promise<string | null> {
    if (!link.offrampJobId) return null;
    const job = await this.deps.offrampState.getJob(link.offrampJobId).catch(() => null);
    return job?.externalStatus ?? null;
  }

  /**
   * Return indicative FX rates for a paid link — SEP-38 GET /prices, no quote
   * consumed (issue 3.5). The response is clearly labelled indicative so the
   * dashboard can show it without burning a firm quote on every page visit.
   *
   * Side effect: persists the indicative rate for the requested `targetCurrency`
   * against the link so `triggerCashOut` can later compute the spread delta.
   *
   * Returns null when the adapter does not implement `indicativePrices` (e.g.
   * a future adapter that can only provide firm quotes).
   */
  async getOfframpPreview(
    linkId: string,
    targetCurrency?: string,
  ): Promise<{ indicative: true; prices: IndicativePrice[]; sourceAmount: string } | null> {
    const link = await this.deps.links.findById(linkId);
    if (!link) throw new HttpError(404, "Link not found");
    if (link.status !== "paid") {
      throw new HttpError(409, `Link must be paid to preview off-ramp (is "${link.status}")`);
    }
    const priceCurrency = targetCurrency ?? link.offrampTargetCurrency ?? undefined;
    const anchor = priceCurrency ? await this.routeForCurrency(priceCurrency) : await this.defaultRoute();
    if (!anchor.offramp.indicativePrices) return null;

    const sourceAmount = link.paidAmount ?? link.amount;
    let prices: IndicativePrice[];
    try {
      prices = await anchor.offramp.indicativePrices({
        sourceAsset: link.asset,
        sourceAmount,
      });
    } catch (err) {
      throw anchorFailure(err, this.deps.logger!);
    }

    // Persist the indicative rate for the target currency so triggerCashOut()
    // can compute the indicative-vs-firm delta (issue 3.5 telemetry).
    const currency = targetCurrency ?? link.offrampTargetCurrency;
    if (currency) {
      const match = prices.find((p) => p.targetCurrency === currency);
      if (match && link.offrampIndicativeRate !== match.price) {
        link.offrampIndicativeRate = match.price;
        await this.deps.links.save(link);
      }
    }

    return { indicative: true, prices, sourceAmount };
  }

  /**
   * Returns every withdrawal type the anchor offers (with each type's field
   * descriptors) and the type to preselect, plus any payout fields the seller
   * has already saved. Saved values are masked to the last 4 chars
   * server-side so the form can pre-fill / indicate "already on file" without
   * ever leaking the raw bank account number to the browser (issues #32, 5.24).
   */
  async getOfframpRequirements(linkId: string, targetCurrency?: string): Promise<{
    types: OfframpRequirementTypes["types"];
    defaultType: string | null;
    savedFields: Record<string, string> | null;
  }> {
    const link = await this.deps.links.findById(linkId);
    if (!link) throw new HttpError(404, "Link not found");

    const seller = await this.deps.sellers.findById(link.sellerId);
    if (!seller) throw new HttpError(404, "seller_not_found");

    // The anchor that would serve the seller's payout currency, else the default one.
    const requirementsCurrency = targetCurrency ?? link.offrampTargetCurrency ?? undefined;
    const anchor = requirementsCurrency ? await this.routeForCurrency(requirementsCurrency) : await this.defaultRoute();

    let requirements: OfframpRequirementTypes;
    try {
      requirements = await anchor.offramp.offrampRequirements(link.asset.code, customerOf(seller));
    } catch (err) {
      // OFFRAMP=none: the route answers 501 offramp_disabled, which clients do not retry.
      if (err instanceof OffRampDisabledError) throw err;
      throw anchorFailure(err, this.deps.logger!);
    }

    const savedFields: Record<string, string> | null = seller.payoutFields
      ? Object.fromEntries(
          Object.entries(seller.payoutFields).map(([k, v]) => [
            k,
            v.length <= 4 ? "****" : `${"*".repeat(v.length - 4)}${v.slice(-4)}`,
          ]),
        )
      : null;

    return { types: requirements.types, defaultType: requirements.defaultType, savedFields };
  }

  /**
   * Apply a matched payment to its link. Returns whether the link advanced to
   * `paid` (so the watcher can decide what to log). Idempotency of the *payment*
   * (processed-tx ledger) is the caller's responsibility; here we additionally
   * guard the domain transition so a duplicate can never double-apply.
   *
   * The watcher emits one `payment.matched` line for every payment it inspects
   * (paid/underpaid/no_memo/unknown_reference/asset_mismatch). Here we ONLY
   * emit `link.transition` when an actual state change is committed, so we
   * do not duplicate the per-payment line. Illegal-transition re-applies
   * emit a single `link.transition.illegal` warning for grep.
   */
  async applyMatch(payment: NormalizedPayment, outcome: MatchOutcome, opts: ServiceCallOptions = {}): Promise<boolean> {
    // Use the ambient logger directly. Watcher passes a per-payment child
    // (`txHash + pagingToken` already bound); elsewhere txHash appears in the
    // per-event payload. Either way pino's parent chain + payload merge gives
    // us the correlations we need without re-binding the same key.
    const log = (opts.logger ?? this.deps.logger!);

    if (outcome.kind === "paid") {
      const link = outcome.link;
      if (!canTransition(link.status, "paid")) {
        log.warn(
          { event: "link.transition.illegal", linkId: link.id, txHash: payment.txHash, from: link.status, to: "paid" },
          "ignored payment (already settled)",
        );
        return false; // already settled/terminal
      }
      const from = link.status;
      await this.deps.links.recordPayment({
        linkId: link.id,
        txHash: payment.txHash,
        operationId: payment.pagingToken,
        payer: payment.from,
        payerMuxed: payment.fromMuxed ?? null,
        amount: normalizeAmount(payment.amount),
        asset: payment.asset,
        ledger: payment.ledger,
        // The buyer's side of a path payment (issue 4.66); null for a plain one.
        sourceAsset: payment.sourceAsset ?? null,
        sourceAmount: payment.sourceAmount ?? null,
        createdAt: Date.now(),
      });
      const cumulative = await this.deps.links.sumPaymentsForLink(link.id);
      link.status = "paid";
      link.txHash = payment.txHash;
      link.payer = payment.from;
      link.paidAmount = cumulative;
      link.overpaidAmount = outcome.overpaid ? normalizeAmount(outcome.overpaidAmount) : null;
      await this.deps.links.save(link);
      metrics.linkStatusTransitionsTotal.inc({ to: "paid" });
      log.info(
        { event: "link.transition", linkId: link.id, txHash: payment.txHash, from, to: "paid", overpaid: outcome.overpaid },
        "link paid",
      );
      const paidAt = Date.parse(payment.createdAt);
      if (!Number.isNaN(paidAt)) metrics.paymentToPaidLatencySeconds.observe((Date.now() - paidAt) / 1000);
      await this.fireWebhook(link, "link.paid", { overpaid: outcome.overpaid, overpaidAmount: link.overpaidAmount });
      return true;
    }

    if (outcome.kind === "underpaid") {
      const link = outcome.link;
      if (!canTransition(link.status, "underpaid")) {
        log.warn(
          { event: "link.transition.illegal", linkId: link.id, txHash: payment.txHash, from: link.status, to: "underpaid" },
          "ignored payment (already settled)",
        );
        return false;
      }
      const from = link.status;
      await this.deps.links.recordPayment({
        linkId: link.id,
        txHash: payment.txHash,
        operationId: payment.pagingToken,
        payer: payment.from,
        payerMuxed: payment.fromMuxed ?? null,
        amount: normalizeAmount(payment.amount),
        asset: payment.asset,
        ledger: payment.ledger,
        // The buyer's side of a path payment (issue 4.66); null for a plain one.
        sourceAsset: payment.sourceAsset ?? null,
        sourceAmount: payment.sourceAmount ?? null,
        createdAt: Date.now(),
      });
      const cumulative = await this.deps.links.sumPaymentsForLink(link.id);
      link.status = "underpaid";
      link.txHash = payment.txHash;
      link.payer = payment.from;
      link.paidAmount = cumulative;
      await this.deps.links.save(link);
      metrics.linkStatusTransitionsTotal.inc({ to: "underpaid" });
      log.info(
        { event: "link.transition", linkId: link.id, txHash: payment.txHash, from, to: "underpaid", outstanding: outcome.outstanding },
        "link underpaid",
      );
      await this.fireWebhook(link, "link.underpaid", { outstanding: outcome.outstanding });
      return false;
    }

    // Other outcomes (no_memo / unknown_reference / asset_mismatch) — these
    // are recorded by the watcher's `payment.matched` line just before the
    // service call. Nothing to log here.
    return false;
  }

  /**
   * Seller voids a link they created by mistake.
   *
   * Idempotent: cancelling an already-`cancelled` link returns the link unchanged
   * (no double-fire of the webhook). Any state from which `cancelled` is not
   * reachable (paid, off-ramp in flight, off-ramp settled, off-ramp failed,
   * already expired) is rejected with 409. 404 if the id is unknown.
   */
  /**
   * Submit a transaction the buyer signed in their own wallet (issue #31).
   *
   * The buyer keeps custody throughout: they build and sign locally, and this
   * only relays the result to Horizon. That makes the XDR entirely
   * attacker-controlled, so it is validated in full before submission — the
   * issue's requirement is "never submit an unvalidated XDR", and the
   * dangerous reading of that is to check the *first* operation and relay the
   * rest unread.
   *
   * Everything below rejects rather than repairs. A transaction that isn't
   * exactly the payment this link asked for is not something to fix up on the
   * buyer's behalf.
   */
  async submitPayment(linkId: string, signedXdr: string, opts: ServiceCallOptions = {}): Promise<{ txHash: string }> {
    const log = opts.logger ?? this.deps.logger!;
    const link = await this.deps.links.findById(linkId);
    if (!link) throw new HttpError(404, "Link not found");
    if (link.status !== "active" && link.status !== "underpaid") {
      throw new HttpError(409, `Link cannot accept payment (is "${link.status}")`);
    }

    let tx: Transaction;
    try {
      const parsed = new Transaction(signedXdr, this.deps.stellar.networkPassphrase);
      tx = parsed;
    } catch (err) {
      // Covers malformed base64, a different network's passphrase, and fee-bump
      // envelopes (which `Transaction` refuses) — all of which are "not the
      // thing we asked you to sign".
      metrics.walletSubmissionsTotal.inc({ outcome: "invalid_xdr" });
      throw new HttpError(400, `invalid_xdr: ${err instanceof Error ? err.message : String(err)}`);
    }

    // ---- exactly one operation -------------------------------------------
    // The core of the check. A transaction whose first operation is the
    // expected payment can carry any number of further operations — a second
    // payment, a changeTrust, an account merge, a setOptions adding a signer.
    // Validating operations[0] and relaying the envelope would sign us up to
    // submit all of them.
    if (tx.operations.length !== 1) {
      throw new HttpError(
        400,
        `Transaction must contain exactly one operation, got ${tx.operations.length}`,
      );
    }
    const op = tx.operations[0]!;
    // A strict-receive path payment is a second accepted shape while paying
    // with another asset is switched on (issues 8.30, 4.65). With the switch
    // off nothing here changes: it is refused like any other operation.
    const paths = this.deps.pathPayments?.enabled ? this.deps.pathPayments : undefined;
    const pathPayment =
      paths && op.type === "pathPaymentStrictReceive" ? (op as Operation.PathPaymentStrictReceive) : null;
    if (op.type !== "payment" && !pathPayment) {
      if (paths && op.type === "pathPaymentStrictSend") {
        // Strict-send fixes what the buyer spends and lets what arrives float.
        throw new HttpError(
          400,
          'Transaction must be a payment or a strict-receive path payment, got "pathPaymentStrictSend": ' +
            "a strict-send path payment can deliver less than the link asks for",
        );
      }
      throw new HttpError(400, `Transaction must be a single payment operation, got "${op.type}"`);
    }
    // What the operation delivers, whichever of the two it is. Every check
    // from here to the memo is on the destination side, and holds for both.
    const payment = pathPayment
      ? { destination: pathPayment.destination, asset: pathPayment.destAsset, amount: pathPayment.destAmount }
      : (op as Operation.Payment);

    // A per-operation source lets the envelope move value out of an account
    // other than the signer's. Nothing about this flow needs it.
    if (op.source && op.source !== tx.source) {
      throw new HttpError(400, "Payment operation must not override the transaction source account");
    }

    // ---- destination, asset, amount, memo ---------------------------------
    const expectedDestination = this.deps.rail.buildRequest({
      destination: link.destination,
      amount: link.amount,
      asset: link.asset,
      reference: link.reference,
      muxedId: link.muxedId,
    }).destination;
    if (payment.destination !== expectedDestination) {
      throw new HttpError(409, "Transaction destination does not match the link destination");
    }

    const txAsset = assetRefOf(payment.asset);
    if (!assetEquals(txAsset, link.asset)) {
      throw new HttpError(
        409,
        `Asset mismatch: link expects ${link.asset.code}, transaction sends ${txAsset.code}`,
      );
    }

    // Overpayment is allowed and reconciled by the watcher's cumulative
    // accounting. For an underpaid link, only the outstanding amount remains
    // due; requiring the original invoice amount here would make the wallet
    // path unable to complete split payments.
    const outstanding = outstandingAmount(link);
    if (compareAmount(payment.amount, outstanding) === "under") {
      throw new HttpError(
        409,
        `Amount too low: link expects ${outstanding}, transaction sends ${payment.amount}`,
      );
    }

    // Memo correlation, unless the link uses a muxed destination, where the id
    // is carried in the address itself and no memo is required.
    if (!link.muxedId) {
      const memo = memoText(tx.memo);
      if (memo !== link.reference) {
        throw new HttpError(409, "Transaction memo does not match the link reference");
      }
    }

    if (pathPayment) await this.assertPathPaymentIsBounded(tx, pathPayment, link, paths!, log);

    const server = new Horizon.Server(this.deps.stellar.horizonUrl);
    try {
      const res = await server.submitTransaction(tx);
      metrics.walletSubmissionsTotal.inc({ outcome: "submitted" });
      log.info(
        { event: "payment.submitted", linkId: link.id, txHash: res.hash, reference: link.reference },
        "wallet-signed payment submitted",
      );
      // Deliberately not marking the link paid here. The watcher owns that
      // transition, from the ledger rather than from our own submit call, so
      // there is exactly one path to `paid` no matter how the payment arrived.
      return { txHash: res.hash };
    } catch (err) {
      const detail =
        typeof err === "object" && err !== null && "response" in err
          ? JSON.stringify((err as { response?: { data?: unknown } }).response?.data ?? {})
          : err instanceof Error
            ? err.message
            : String(err);
      const reason = horizonPaymentReason(err);
      metrics.walletSubmissionsTotal.inc({ outcome: "rejected" });
      log.warn({ event: "payment.submit.failed", linkId: link.id, error: detail, reason }, "wallet submit rejected");
      throw new HttpError(409, "payment_rejected", { reason, detail });
    }
  }

  /**
   * Relay the refund transaction the seller signed in their own wallet
   * (issue 4.60).
   *
   * The browser signs the XDR 4.59 built and hands it back, so the envelope is
   * attacker-controlled until proven otherwise. A transaction's hash covers
   * everything but its signatures, so the signed envelope must hash to exactly
   * the stored `unsignedTxHash`; the field checks before that name what
   * differs and are a second line of defence.
   *
   * `failed` releases the amount to be refunded again, so getting it wrong pays
   * a buyer twice. The order is therefore:
   *
   *  1. move `prepared` to `submitted`, storing the hash, conditionally. Of two
   *     concurrent submits one wins and only that one calls Horizon; if this
   *     write fails, nothing is sent;
   *  2. call Horizon;
   *  3. move to `failed` only when Horizon definitely rejected the transaction
   *     (see `definiteRejection`). A timeout, a 5xx or a dropped connection
   *     leaves it `submitted`, and the poller (2.15) settles it from the ledger.
   *
   * Success needs no further write, and nothing here marks the refund
   * `confirmed`: that comes from the ledger.
   */
  async submitRefund(
    linkId: string,
    refundId: string,
    signedXdr: string,
    opts: ServiceCallOptions = {},
    now = Date.now(),
  ): Promise<SubmittedRefund> {
    const log = opts.logger ?? this.deps.logger!;
    const refunds = this.deps.refunds;
    if (!refunds) throw new HttpError(501, "refunds_disabled");

    const link = await this.deps.links.findById(linkId);
    if (!link) throw new HttpError(404, "not_found");

    const refund = await refunds.findById(refundId);
    // An unknown id, a refund of a different link, and another seller's refund
    // all read the same: the caller learns nothing about ids that are not
    // theirs (issue #41).
    if (!refund || refund.linkId !== link.id || refund.sellerId !== link.sellerId) {
      throw new HttpError(404, "not_found");
    }

    const tx = parseSignedRefund(signedXdr, this.deps.stellar.networkPassphrase);
    const hash = tx.hash().toString("hex");

    const [current] = await this.expireStaleRefunds([refund], now);
    if (current!.status !== "prepared") return alreadyHandled(current!, hash);

    assertPreparedRefund(tx, refund, link.destination);

    if (!(await refunds.transition(refund.id, "prepared", "submitted", { txHash: hash }))) {
      return alreadyHandled((await refunds.findById(refund.id)) ?? refund, hash);
    }
    const submitted: Refund = { ...refund, status: "submitted", txHash: hash, updatedAt: now };

    try {
      await new Horizon.Server(this.deps.stellar.horizonUrl).submitTransaction(tx);
    } catch (err) {
      return this.refundSubmitFailed(submitted, hash, err, log);
    }
    metrics.refundSubmissionsTotal.inc({ outcome: "submitted" });
    log.info(
      { event: "refund.submitted", linkId: link.id, refundId: refund.id, txHash: hash },
      "wallet-signed refund submitted",
    );
    return { refund: submitted, txHash: hash, outcome: "submitted" };
  }

  /** What to answer when Horizon did not accept the refund, or did not say. */
  private async refundSubmitFailed(
    refund: Refund,
    txHash: string,
    err: unknown,
    log: Logger,
  ): Promise<SubmittedRefund> {
    const context = { linkId: refund.linkId, refundId: refund.id, txHash };
    const resultCodes = definiteRejection(err);
    if (!resultCodes) {
      metrics.refundSubmissionsTotal.inc({ outcome: "unknown" });
      log.warn(
        { event: "refund.submit.unknown", ...context, error: err instanceof Error ? err.message : String(err) },
        "no definite answer from Horizon; the refund stays submitted until the ledger settles it",
      );
      return { refund, txHash, outcome: "unknown" };
    }

    const reason = horizonPaymentReason(err);
    metrics.refundSubmissionsTotal.inc({ outcome: "rejected" });
    log.warn({ event: "refund.submit.failed", ...context, reason, resultCodes }, "wallet refund submit rejected");
    try {
      await this.settleRefund(refund, "failed", reason, log);
    } catch (writeError) {
      // The row stays `submitted` and keeps its amount reserved; the poller
      // fails it once the ledger shows nothing.
      log.error(
        { event: "refund.submit.settle_failed", ...context, error: String(writeError) },
        "could not record the rejection",
      );
    }
    throw new HttpError(409, "payment_rejected", { reason, resultCodes });
  }

  /**
   * What a path payment has to pass beyond a plain payment's checks (issue
   * 4.65). It has a source side a plain payment does not: an asset, a path,
   * and the most the buyer agrees to spend. A broken or tampered checkout can
   * set those against the buyer, and a signed transaction with no near expiry
   * can land minutes later at a much worse price.
   *
   * The cheap checks come first. The quote is last, so Horizon is asked only
   * about a transaction that is otherwise acceptable.
   */
  private async assertPathPaymentIsBounded(
    tx: Transaction,
    op: Operation.PathPaymentStrictReceive,
    link: PaymentLink,
    config: PathPaymentsConfig,
    log: Logger,
  ): Promise<void> {
    const sendAsset = assetRefOf(op.sendAsset);
    if (assetEquals(sendAsset, link.asset)) {
      throw new HttpError(
        400,
        `Path payment must send another asset than ${link.asset.code}: pay the link's own asset with a plain payment`,
      );
    }
    if (!config.sourceAssets.some((allowed) => assetEquals(allowed, sendAsset))) {
      throw new HttpError(409, `Source asset ${sendAsset.code} is not accepted for path payments`, {
        reason: "source_asset_not_allowed",
      });
    }
    // The protocol's own limit. Refused here so that it is not Horizon that
    // says so, after everything else was accepted.
    if (op.path.length > MAX_PATH_ASSETS) {
      throw new HttpError(
        400,
        `Path payment has ${op.path.length} path assets, at most ${MAX_PATH_ASSETS} are allowed`,
      );
    }

    // The transaction has to expire with the quote it was built from. Without
    // a `maxTime`, or with a distant one, it could be held back and submitted
    // when the path costs the buyer far more, up to `sendMax`.
    const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
    if (!Number.isFinite(maxTime) || maxTime <= 0) {
      throw new HttpError(400, "Path payment must expire: the transaction has no timeBounds.maxTime");
    }
    const now = (config.now ?? Date.now)();
    const latest = Math.floor((now + config.quoteTtlMs + PATH_EXPIRY_GRACE_MS) / 1000);
    if (maxTime > latest) {
      throw new HttpError(
        400,
        `Path payment expires too late: timeBounds.maxTime is ${maxTime}, at most ${latest} is allowed`,
      );
    }

    // `sendMax` against what the path costs now. The checkout adds the allowed
    // slippage once; twice that is the most a correct checkout can be off by
    // while a quote stands, so anything above it was not built from a quote.
    let quotes: PathQuote[];
    try {
      quotes = await quoteStrictReceive({
        client: config.horizon,
        source: [sendAsset],
        destAsset: link.asset,
        destAmount: normalizeAmount(op.destAmount),
      });
    } catch (err) {
      // Fail closed: with no price to hold `sendMax` to, nothing is relayed.
      log.warn(
        {
          event: "payment.submit.quote_failed",
          linkId: link.id,
          error: err instanceof Error ? err.message : String(err),
        },
        "path payment not relayed: no quote to check it against",
      );
      throw new HttpError(503, "horizon_unavailable", { retryable: true });
    }
    const quote = quotes.find((candidate) => assetEquals(candidate.sourceAsset, sendAsset));
    if (!quote) {
      throw new HttpError(409, "payment_rejected", {
        reason: "no_path",
        detail: `No path from ${sendAsset.code} to ${link.asset.code} right now`,
      });
    }
    const limit = sendMaxFor(quote.sourceAmount, 2 * config.maxSlippageBps);
    if (toStroops(op.sendMax) > toStroops(limit)) {
      throw new HttpError(409, "payment_rejected", {
        reason: "price_moved",
        detail: `sendMax ${normalizeAmount(op.sendMax)} ${sendAsset.code} is above ${limit}, the most allowed for a path that costs ${quote.sourceAmount} now`,
      });
    }
  }

  /**
   * What a buyer's account can pay this link with besides the link's own
   * asset, and how much of each it takes right now (issue 4.64).
   *
   * The path search runs here and not in the browser, so that the slippage,
   * the allowlist of source assets and the lifetime of a quote are the
   * server's. What `submitPayment` later holds a path payment to has to come
   * from the same place that quoted it.
   *
   * Only the outstanding amount is quoted, the amount `submitPayment`
   * requires, so an underpaid link is not offered a path that pays it twice.
   */
  async getPayOptions(linkId: string, account: string, opts: ServiceCallOptions = {}): Promise<PayOptions> {
    const log = opts.logger ?? this.deps.logger!;
    const config = this.deps.pathPayments;
    // The switch comes first: while it is off this endpoint does not exist,
    // whatever was asked of it.
    if (!config?.enabled) throw new HttpError(501, "path_payments_disabled");
    if (!StrKey.isValidEd25519PublicKey(account)) throw new HttpError(400, "invalid_account");

    const link = await this.deps.links.findById(linkId);
    if (!link) throw new HttpError(404, "not_found");
    if (link.status !== "active" && link.status !== "underpaid") {
      throw new HttpError(409, "link_not_payable", { status: link.status });
    }

    const amount = outstandingAmount(link);
    // Stamped before Horizon is asked, so a quote never claims to be younger
    // than it is.
    const quotedAt = (config.now ?? Date.now)();
    // Both amounts are asked of Horizon the same way and fail the same way.
    const quoteFor = async (destAmount: string): Promise<PathQuote[]> => {
      try {
        return await quoteStrictReceive({
          client: config.horizon,
          source: account,
          destAsset: link.asset,
          destAmount,
        });
      } catch (err) {
        // Horizon answers 404 for an account that is not on the ledger. Such a
        // buyer holds nothing to pay with, which is an answer and not an outage.
        if (!isNotFound(err)) {
          const retryable = isRetryable(err);
          log.warn(
            {
              event: "pay_options.quote_failed",
              linkId: link.id,
              retryable,
              error: err instanceof Error ? err.message : String(err),
            },
            "path quote failed",
          );
          // No response, a 429 or a 5xx: Horizon is unavailable and asking
          // again may work. Any other refusal would be refused again.
          if (retryable) throw new HttpError(503, "horizon_unavailable", { retryable: true });
          throw new HttpError(502, "quote_failed", { retryable: false });
        }
        return [];
      }
    };

    // Nothing owed is nothing to quote, and Horizon refuses a zero amount.
    const owed = toStroops(amount);
    if (owed <= 0n) return { linkAsset: link.asset, amount, options: [] };

    const allowed = (await quoteFor(amount)).filter((quote) =>
      config.sourceAssets.some((asset) => assetEquals(asset, quote.sourceAsset)),
    );

    // A thin book prices the first units well and the last ones badly (issue
    // 2.18). Each quote is held against what 1% of the amount costs per unit;
    // an option whose price cannot be compared is not offered.
    const slice = fromStroops((owed + 99n) / 100n);
    const small = allowed.length > 0 ? await quoteFor(slice) : [];
    const compared = allowed.flatMap((quote) => {
      const reference = small.find((candidate) => assetEquals(candidate.sourceAsset, quote.sourceAsset));
      if (!reference) return [];
      const impact = priceImpactBps(
        { sourceAmount: quote.sourceAmount, destAmount: amount },
        { sourceAmount: reference.sourceAmount, destAmount: slice },
      );
      return [{ quote, priceImpactBps: impact }];
    });
    const { options: kept, reason } = filterByPriceImpact(compared, config.maxPriceImpactBps);

    const options = kept.map(({ quote }) => ({
      sourceAsset: quote.sourceAsset,
      sourceAmount: quote.sourceAmount,
      sendMax: sendMaxFor(quote.sourceAmount, config.maxSlippageBps),
      path: quote.path,
      quotedAt,
      expiresAt: quotedAt + config.quoteTtlMs,
    }));
    return { linkAsset: link.asset, amount, options, ...(reason ? { reason } : {}) };
  }

  async cancelLink(id: string): Promise<PaymentLink> {
    const link = await this.deps.links.findById(id);
    if (!link) throw new HttpError(404, "Link not found");

    // Idempotent: already cancelled -> no-op success, no second webhook.
    if (link.status === "cancelled") return link;

    if (!canTransition(link.status, "cancelled")) {
      throw new HttpError(409, `Link cannot be cancelled (is "${link.status}")`);
    }

    link.status = "cancelled";
    await this.deps.links.save(link);
    await this.fireWebhook(link, "link.cancelled", {});
    return link;
  }

  /**
   * Move any TTL'd link whose `expiresAt` is in the past to `expired`.
   *
   * Respects `canTransition`: only `active` and `underpaid` can become `expired`
   * (the transition table forbids everything else — paid and the off-ramp
   * states stay as-is). Idempotent across runs: a link already `expired` has
   * `status === "expired"` which fails the OPEN filter and is skipped.
   *
   * Returns the number of links flipped this sweep, so the caller can decide
   * whether to log. `now` is injected so tests can drive the clock.
   */
  async sweepExpired(now: number): Promise<number> {
    // Every open link in the deployment, not one seller's. This used to read
    // sellers.getDefault() and sweep only that tenant, which meant a second
    // seller's links never expired at all — they stayed payable forever.
    const all = [
      ...(await this.deps.links.listByStatus("active")),
      ...(await this.deps.links.listByStatus("underpaid")),
    ];
    let moved = 0;
    for (const link of all) {
      if (link.expiresAt === null || link.expiresAt >= now) continue;
      if (!canTransition(link.status, "expired")) continue; // defense in depth
      link.status = "expired";
      await this.deps.links.save(link);
      await this.fireWebhook(link, "link.expired", { expiresAt: link.expiresAt });
      moved++;
    }
    return moved;
  }

  /**
   * A payment matched the memo of a link that is no longer open (expired or
   * cancelled). The link must not be resurrected — record the payment as
   * unmatched so the seller can refund the buyer out-of-band.
   *
   * The receiving link is included so the webhook payload carries the link
   * context the seller needs to identify the buyer and refund.
   */
  async recordUnmatchedPayment(payment: NormalizedPayment, link: PaymentLink): Promise<void> {
    await this.fireWebhook(link, "payment.unmatched", {
      payer: payment.from,
      paymentAmount: payment.amount,
      paymentAsset: payment.asset,
      paymentTxHash: payment.txHash,
    });
  }

  /**
   * The anchor a cash-out in `targetCurrency` goes through. Without a router it
   * is the one anchor this deployment was built with; with one, a currency no
   * enabled anchor serves is `422 corridor_unavailable`.
   */
  private async routeForCurrency(targetCurrency: string): Promise<AnchorRoute> {
    if (!this.deps.anchors) {
      return { domain: this.anchorDomain ?? this.deps.offramp.mode, offramp: this.deps.offramp, kyc: this.deps.kyc };
    }
    const route = await this.deps.anchors.forCurrency(targetCurrency);
    if (!route) {
      throw new HttpError(422, "corridor_unavailable", {
        message: `No enabled anchor serves payouts in ${targetCurrency}.`,
        targetCurrency,
      });
    }
    return route;
  }

  /** The default anchor, for requests that name no currency. */
  private async defaultRoute(): Promise<AnchorRoute> {
    if (!this.deps.anchors) {
      return { domain: this.anchorDomain ?? this.deps.offramp.mode, offramp: this.deps.offramp, kyc: this.deps.kyc };
    }
    const route = await this.deps.anchors.fallback();
    if (!route) {
      throw new HttpError(422, "corridor_unavailable", { message: "No anchor is enabled for cash-out." });
    }
    return route;
  }

  /**
   * The off-ramp adapter that owns a stored job. A job keeps polling on the
   * anchor that created it however the anchor list has changed since; a label
   * nobody recognises (a legacy row) falls back to the default.
   */
  private async offrampForJob(jobId: string): Promise<OffRampPort> {
    if (!this.deps.anchors) return this.deps.offramp;
    const stored = await this.deps.offrampState.getJob(jobId).catch(() => null);
    const route = stored ? await this.deps.anchors.forJob(stored.anchor) : null;
    return (route ?? (await this.deps.anchors.fallback()))?.offramp ?? this.deps.offramp;
  }

  /**
   * KYC is keyed by seller, never by link — a live cash-out is impossible
   * until the anchor has actually accepted this seller's identity. `status()`
   * re-syncs rather than trusting a cached value, since paying out against
   * stale/rejected KYC is exactly the failure this gate exists to prevent.
   */
  private async assertKycAccepted(
    customer: AnchorCustomer,
    route: AnchorAuthRoute,
    opts: ServiceCallOptions = {},
    kyc: KycPort = this.deps.kyc,
  ): Promise<void> {
    let status: string;
    try {
      status = (await kyc.status(customer)).status;
      // A system read: the gate decrypts the record to learn its status and
      // hands no identity value to anyone, so the row lists no fields (issue 8.15).
      await this.deps.piiAudit?.record({
        sellerId: customer.sellerId,
        actorType: "system",
        actorId: CASH_OUT_GATE_ACTOR,
        action: "kyc.read",
        requestId: opts.requestId ?? null,
      });
    } catch (err) {
      if (err instanceof AnchorAuthRequiredError) throw anchorAuthRequired(route);
      if (err instanceof AnchorHttpError || err instanceof AnchorConfigError || err instanceof AnchorCapabilityError) throw anchorFailure(err, this.deps.logger!);
      throw err;
    }
    if (status !== "ACCEPTED") throw new HttpError(403, "kyc_required");
  }

  /**
   * Fetch a firm quote for a cash-out — gross, fee, and net — without
   * initiating anything (issue 1.5). Same gates as `triggerCashOut` up to
   * the quote step, so the seller sees exactly the numbers they'd get by
   * actually committing, but nothing state-changing happens here: no quote
   * is initiated, no job is created, the link is left untouched.
   */
  async quoteCashOut(
    linkId: string,
    targetCurrency: string,
    withdrawType?: string,
    opts: ServiceCallOptions = {},
  ): Promise<OffRampQuote> {
    const log = (opts.logger ?? this.deps.logger!);
    const link = await this.deps.links.findById(linkId);
    if (!link) throw new HttpError(404, "Link not found");
    assertCanCashOut(link);
    const anchor = await this.routeForCurrency(targetCurrency);
    if (!this.health.isAvailable(anchor.domain)) {
      throw new HttpError(503, "anchor_unavailable");
    }
    const seller = await this.deps.sellers.findById(link.sellerId);
    if (!seller) throw new HttpError(404, "seller_not_found");
    const customer = customerOf(seller);
    await this.assertKycAccepted(customer, "quote", opts, anchor.kyc);

    const sourceAmount = link.paidAmount ?? link.amount;
    try {
      return await anchor.offramp.quote(
        { linkId: link.id, sourceAsset: link.asset, sourceAmount, targetCurrency, customer, withdrawType },
        { logger: log },
      );
    } catch (err) {
      if (err instanceof AnchorAuthRequiredError) throw anchorAuthRequired("quote");
      throwIfUnknownWithdrawType(err, withdrawType);
      if (err instanceof OffRampDisabledError) throw err;
      if (err instanceof OffRampRejectedError) throw offRampRejected(err);
      throw anchorFailure(err, log);
    }
  }

  /** Seller-initiated cash-out: quote -> initiate -> move link to offramp_pending. */
  async triggerCashOut(
    linkId: string,
    body: CashOutBody,
    opts: ServiceCallOptions = {},
  ): Promise<{
    job: OffRampJob & {
      quoteExpiresAt: number;
      quoteExpiresInSeconds: number;
      quoteKind: OffRampQuote["quoteKind"];
    };
    initiation: OffRampInitiation;
  }> {
    const baseLog = (opts.logger ?? this.deps.logger!);
    const link = await this.deps.links.findById(linkId);
    if (!link) throw new HttpError(404, "Link not found");
    assertCanCashOut(link);
    const child = baseLog.child({ linkId: link.id });
    const previousJobId = await this.assertPreviousWithdrawalTerminal(link);

    // Merge: previously-saved fields are the base; submitted fields override.
    // This means the seller only needs to re-enter fields they want to change
    // (issue #32). The seller is keyed by the link's owner, not a global default.
    const seller = await this.deps.sellers.findById(link.sellerId);
    if (!seller) throw new HttpError(404, "seller_not_found");
    const mergedFields: Record<string, string> = {
      ...(seller.payoutFields ?? {}),
      ...body.payoutFields,
    };

    // The anchor serving this payout currency (issue 3.21).
    const anchor = await this.routeForCurrency(body.targetCurrency);

    // Fail fast when the breaker is open: never attempt to call a known-dead
    // anchor. The HTTP layer maps this to 503 anchor_unavailable.
    if (!this.health.isAvailable(anchor.domain)) {
      throw new HttpError(503, "anchor_unavailable");
    }

    const customer = customerOf(seller);
    await this.assertKycAccepted(customer, "cash_out", opts, anchor.kyc);

    const sourceAmount = link.paidAmount ?? link.amount;

    // Extracted so the expiry guard below can ask for a second, fresh quote
    // without duplicating the request shape.
    const fetchFreshQuote = () =>
      anchor.offramp.quote({
        linkId: link.id,
        sourceAsset: link.asset,
        sourceAmount,
        targetCurrency: body.targetCurrency,
        customer,
        withdrawType: body.withdrawType,
      }, { logger: child });

    const from = link.status;
    const claimed = await this.deps.links.claimForCashOut(link.id, ["paid", "offramp_failed"]);
    if (!claimed) {
      throw new HttpError(409, "cashout_already_in_progress");
    }
    link.status = "offramp_pending";

    let quote: OffRampQuote;
    let initiation: OffRampInitiation;
    const t0 = Date.now();
    try {
      if (body.quoteId) {
        const stored = await this.deps.offrampState.getQuote(body.quoteId);
        if (!stored) {
          throw new HttpError(409, "quote_mismatch");
        }
        if (
          stored.linkId !== link.id ||
          stored.buyCurrency !== body.targetCurrency ||
          stored.sellAmount !== sourceAmount
        ) {
          throw new HttpError(409, "quote_mismatch");
        }
        if (Number.isNaN(stored.expiresAt) || Date.now() >= stored.expiresAt) {
          throw new HttpError(409, `quote_expired: Quote ${stored.quoteId} has expired`);
        }
        // Replay exactly what the seller was shown. A row saved before the
        // amounts were persisted cannot be confirmed by id: recomputing them
        // here would record figures the seller never agreed to.
        const quoted = stored.quotedAmounts;
        if (!quoted) {
          throw new HttpError(409, "quote_mismatch");
        }

        quote = {
          quoteId: stored.quoteId,
          sourceAsset: stored.sellAsset,
          sourceAmount: stored.sellAmount,
          targetCurrency: stored.buyCurrency,
          targetAmount: quoted.targetAmount,
          rate: quoted.rate,
          expiresAt: stored.expiresAt,
          fee: { amount: quoted.feeAmount, currency: stored.buyCurrency, source: quoted.feeSource },
          netTargetAmount: quoted.netTargetAmount,
          // Legacy rows predate indicative quotes, so a missing kind is firm.
          quoteKind: quoted.quoteKind ?? "firm",
        };
      } else {
        quote = await fetchFreshQuote();

        // Guard: reject quotes with unparsable or already-expired expiresAt.
        if (isQuoteExpired(quote)) {
          // One automatic re-quote in case of clock skew or a very short TTL.
          quote = await fetchFreshQuote();
          if (isQuoteExpired(quote)) {
            throw new QuoteExpiredError(quote.quoteId);
          }
        }
        child.info(
          {
            event: "cashout.quote",
            anchor: anchor.offramp.mode,
            quoteId: quote.quoteId,
            targetCurrency: quote.targetCurrency,
            targetAmount: quote.targetAmount,
            rate: quote.rate,
            durationMs: Date.now() - t0,
          },
          "cash-out quoted",
        );
      }

      const t1 = Date.now();
      initiation = await anchor.offramp.initiate({
        linkId: link.id,
        quoteId: quote.quoteId,
        payout: { currency: body.targetCurrency, fields: mergedFields },
        customer,
      }, { logger: child });
      child.info(
        {
          event: "cashout.initiate",
          anchor: anchor.offramp.mode,
          jobId: initiation.jobId,
          durationMs: Date.now() - t1,
        },
        "cash-out initiated",
      );
    } catch (err) {
      await this.deps.links.releaseCashOutClaim(link.id, from);
      link.status = from;
      const message = err instanceof Error ? err.message : String(err);
      child.error(
        { event: "cashout.error", anchor: anchor.offramp.mode, error: message },
        "cash-out failed",
      );
      if (err instanceof HttpError) throw err;
      if (err instanceof AnchorAuthRequiredError) throw anchorAuthRequired("cash_out");
      if (err instanceof QuoteExpiredError) {
        throw new HttpError(409, `quote_expired: ${err.message}`);
      }
      throwIfUnknownWithdrawType(err, body.withdrawType);
      if (err instanceof OffRampDisabledError) throw err;
      if (err instanceof OffRampRejectedError) throw offRampRejected(err);
      throw anchorFailure(err, child);
    }

    // Persist the (unmasked) merged fields for future reuse — never logged.
    if (Object.keys(mergedFields).length > 0) {
      await this.deps.sellers.savePayoutFields(seller.id, mergedFields);
    }

    const jobId = initiation.jobId;
    // A retry starts from a clean slate: nothing from the failed attempt may
    // survive into the new attempt's rate, fee or net-amount fields.
    link.offrampRate = null;
    link.offrampRateDelta = null;
    link.offrampFeeAmount = null;
    link.offrampFeeCurrency = null;
    link.offrampFeeSource = null;
    link.offrampNetTargetAmount = null;
    const initialOfframpStatus = initiation.kind === "transfer" ? "awaiting_transfer" : "pending";
    link.status = "offramp_pending";
    link.offrampJobId = jobId;
    link.offrampTargetCurrency = quote.targetCurrency;
    link.offrampStatus = initialOfframpStatus;

    // Telemetry (issue 3.5): persist the firm rate and the spread vs. indicative.
    // offrampIndicativeRate may already be set if the seller visited the preview
    // endpoint before committing; if not, we leave it null so the delta is skipped.
    link.offrampRate = quote.rate;
    if (link.offrampIndicativeRate !== null) {
      const indicative = Number(link.offrampIndicativeRate);
      const firm = Number(quote.rate);
      if (Number.isFinite(indicative) && Number.isFinite(firm) && indicative !== 0) {
        // Delta: firm − indicative (positive = anchor moved rate in seller's favour).
        link.offrampRateDelta = (firm - indicative).toFixed(6);
      }
    }

    // Fee (issue 1.5): persisted at initiation time so a receipt can reproduce
    // gross/fee/net without recomputing against a rate that may have moved on.
    link.offrampFeeAmount = quote.fee.amount;
    link.offrampFeeCurrency = quote.fee.currency;
    link.offrampFeeSource = quote.fee.source;
    link.offrampNetTargetAmount = quote.netTargetAmount;

    await this.deps.links.save(link);
    metrics.linkStatusTransitionsTotal.inc({ to: "offramp_pending" });
    child.info(
      {
        event: "link.transition",
        linkId: link.id,
        from,
        to: "offramp_pending",
        jobId,
        ...(previousJobId !== null && { retry: true, previousJobId }),
      },
      "cash-out initiated, link moved to offramp_pending",
    );
    if (previousJobId !== null) {
      child.info({ event: "cashout.retry", linkId: link.id, previousJobId, jobId }, "cash-out retried");
    }
    this.cashOutStartedAt.set(link.id, Date.now());

    // Passive telemetry (issue #20, 3.8) — never blocks the cash-out response.
    const storedJob = await this.deps.offrampState.getJob(jobId).catch(() => null);
    void this.recordTelemetry(jobId, {
      anchorDomain: storedJob?.anchor ?? anchor.offramp.mode,
      corridor: `${link.asset.code}/${quote.targetCurrency}`,
      sellAsset: link.asset.code,
      sellAmount: sourceAmount,
      indicativeRate: link.offrampIndicativeRate,
      quotedRate: quote.rate,
      quotedAt: t0,
      initiatedAt: Date.now(),
      status: "initiated",
    });

    const job: OffRampJob = {
      jobId,
      linkId: link.id,
      status: initialOfframpStatus,
      targetCurrency: quote.targetCurrency,
      targetAmount: quote.targetAmount,
      rate: quote.rate,
    };

    // Emit offramp.transfer_required if the initiation provides transfer instructions immediately.
    // This is the "transfer" kind from SEP-6/SEP-24 where the anchor provides deposit instructions right away.
    if (initiation.kind === "transfer") {
      await this.fireWebhook(link, "offramp.transfer_required", {
        transfer: initiation.transfer,
        jobId,
      }, opts);
      // Mark the transfer as notified so we don't re-fire on subsequent polls.
      await this.deps.offrampState.updateJob(jobId, { transferNotifiedAt: Date.now() });
    }

    const now = Date.now();
    const quoteExpiresInSeconds = Math.max(0, Math.floor((quote.expiresAt - now) / 1000));

    return {
      // quoteKind rides along so the dashboard can tell the seller whether this
      // number is the anchor's promise or our own arithmetic (issue 3.22). An
      // indicative quote is a real quote; it is just not the anchor's word.
      job: { ...job, quoteExpiresAt: quote.expiresAt, quoteExpiresInSeconds, quoteKind: quote.quoteKind },
      initiation,
    };
  }

  /**
   * Retrieves any pending transfer instructions for a cash-out (e.g. SEP-24 pending_user_transfer_start).
   * Returns null if the link does not exist, has no offramp job, or has no pending transfer instructions.
   */
  async getCashOutTransfer(linkId: string, opts: ServiceCallOptions = {}): Promise<WithdrawTransfer | null> {
    const link = await this.deps.links.findById(linkId);
    if (!link) return null;
    // Instructions only matter while the withdrawal is open. A link that was never
    // cashed out, or whose payout already settled or failed, has nothing to send.
    if (link.status !== "offramp_pending") {
      throw new HttpError(409, `Link must be offramp_pending to fetch transfer instructions (is "${link.status}")`);
    }
    if (!link.offrampJobId) return null;
    try {
      // Circuit breaker open: do not add load to a struggling anchor; the stored copy below answers.
      const stored = await this.deps.offrampState.getJob(link.offrampJobId).catch(() => null);
      const owner = this.deps.anchors && stored ? await this.deps.anchors.forJob(stored.anchor) : null;
      if (!this.health.isAvailable(owner?.domain ?? this.anchorDomain)) throw new Error("anchor_unavailable");
      const job = await (await this.offrampForJob(link.offrampJobId)).status(link.offrampJobId, opts);
      return job.transfer ?? null;
    } catch (err) {
      // No live anchor session for this seller: the seller has to reconnect, same
      // as quoting a cash-out. Do not paper over it with a stored copy.
      if (err instanceof AnchorAuthRequiredError) throw anchorAuthRequired();
      // The anchor could not be asked right now (offline, or the seller's session expired). Fall back to
      // what was stored the last time it answered rather than hide instructions the seller still needs.
      (opts.logger ?? this.deps.logger)?.warn(
        { event: "cashout.transfer.status_failed", linkId, err },
        "could not refresh the anchor status for transfer instructions; using the stored transfer",
      );
      const stored = await this.deps.offrampState.getJob(link.offrampJobId);
      return stored?.transfer ?? null;
    }
  }

  /**
   * Record the seller's CLAIM that they sent the on-chain transfer to the
   * anchor (issue 4.32). Stored unverified for the reconciliation report to
   * check on Horizon. The first claim wins: a second, different hash is
   * refused so evidence of a duplicate transfer is not overwritten; the same
   * hash again is a no-op.
   */
  async recordTransferSent(linkId: string, hash: string): Promise<{ jobId: string; hash: string }> {
    const link = await this.deps.links.findById(linkId);
    if (!link) throw new HttpError(404, "not_found");
    if (!link.offrampJobId) throw new HttpError(409, "no_cashout_in_progress");
    const job = await this.deps.offrampState.getJob(link.offrampJobId);
    if (!job) throw new HttpError(409, "no_cashout_in_progress");
    if (job.sellerTxHash && job.sellerTxHash !== hash) {
      throw new HttpError(409, "transfer_already_recorded");
    }
    if (!job.sellerTxHash) await this.deps.offrampState.updateJob(job.jobId, { sellerTxHash: hash });
    return { jobId: job.jobId, hash };
  }

  /** Advance any pending cash-outs by polling the off-ramp adapter. */
  async pollCashOuts(opts: ServiceCallOptions = {}): Promise<void> {
    const log = (opts.logger ?? this.deps.logger!);
    const pending = await this.deps.links.listByStatus("offramp_pending");
    const now = Date.now();
    for (const listed of pending) {
      // One poll per link at a time. A tick that outlives the interval (slow
      // anchor, many pending links), or a manual trigger beside the timer,
      // would otherwise settle the same link twice and fire its webhook twice.
      if (this.pollingLinkIds.has(listed.id)) {
        log.debug({ event: "cashout.poll.skipped", linkId: listed.id }, "cash-out poll already in flight");
        continue;
      }
      this.pollingLinkIds.add(listed.id);
      try {
        // The list may be stale if another tick finished this link since it was read.
        const link = (await this.deps.links.findById(listed.id)) ?? listed;
        if (link.status !== "offramp_pending") continue;
        await this.pollCashOutLink(link, now, log, opts);
      } finally {
        this.pollingLinkIds.delete(listed.id);
      }
    }
  }

  /**
   * Confirm submitted refunds from the ledger (issue #538).
   *
   * `submitted` only means Horizon accepted the signed transaction into its
   * queue, not that it succeeded. Each tick looks the stored hash up and
   * settles the refund exactly once:
   *
   *  - successful, paying the stored destination, asset, amount and memo ->
   *    `confirmed`;
   *  - successful but different from what was prepared -> `failed` with
   *    `ledger_mismatch`, logged at error level: 4.60 prepared the
   *    transaction, so a mismatch means something outside Quay signed or
   *    altered it;
   *  - on the ledger with `successful: false` -> `failed` with Horizon's
   *    result code;
   *  - still unknown after REFUND_NOT_FOUND_TIMEOUT_MS, by a Horizon that has
   *    read the ledger past the transaction's time bounds -> `failed` with
   *    `not_found_on_ledger`.
   *
   * `failed` releases the amount to be refunded again, so it is only written on
   * evidence. A Horizon error leaves the refund `submitted` for the next tick:
   * an outage is not evidence about the ledger. Neither is a 404 from a Horizon
   * that is behind.
   *
   * Unsigned refunds whose time bounds have passed are released here too. `transition` is conditional on
   * the stored status and `pollingRefundIds` keeps overlapping ticks apart, so
   * the same refund can never be settled twice.
   */
  async pollRefunds(opts: ServiceCallOptions = {}): Promise<void> {
    const log = opts.logger ?? this.deps.logger!;
    const refunds = this.deps.refunds;
    const horizon = this.deps.horizon;
    // The container wires both; a fixture without them never polls refunds.
    if (!refunds || !horizon) return;

    await this.expireStaleRefunds(await refunds.listByStatus("prepared"));

    const submitted = await refunds.listByStatus("submitted");
    const now = Date.now();
    for (const listed of submitted) {
      // One poll per refund at a time. A tick that outlives the interval, or a
      // manual trigger beside the timer, would otherwise settle it twice.
      if (this.pollingRefundIds.has(listed.id)) {
        log.debug({ event: "refund.poll.skipped", refundId: listed.id }, "refund poll already in flight");
        continue;
      }
      this.pollingRefundIds.add(listed.id);
      try {
        // The list may be stale if another tick settled it since it was read.
        const refund = (await refunds.findById(listed.id)) ?? listed;
        if (refund.status !== "submitted") continue;
        // Signing does not change a hash, so the prepared one names the same
        // transaction if the submitted one was never recorded.
        const txHash = refund.txHash ?? refund.unsignedTxHash;
        if (!txHash) {
          // Submitted without a hash can never be found on the ledger.
          await this.settleRefund(refund, "failed", "missing_tx_hash", log);
          continue;
        }
        await this.pollRefund(refund, txHash, now, log);
      } catch (err) {
        log.warn(
          {
            event: "refund.poll.error",
            refundId: listed.id,
            error: err instanceof Error ? err.message : String(err),
          },
          "refund poll failed",
        );
      } finally {
        this.pollingRefundIds.delete(listed.id);
      }
    }
  }

  /** One refund's share of {@link pollRefunds}. */
  private async pollRefund(refund: Refund, txHash: string, now: number, log: Logger): Promise<void> {
    const horizon = this.deps.horizon!;

    let tx: HorizonTransaction | null;
    let payments: HorizonPayment[] = [];
    let ingestedPastExpiry = false;
    try {
      tx = await horizon.getTransaction(txHash);
      if (tx?.successful) payments = await horizon.getPayments(txHash);
      if (!tx && now - refund.updatedAt >= LinkService.REFUND_NOT_FOUND_TIMEOUT_MS) {
        // No ledger closing after the time bounds can include the transaction,
        // so a Horizon that has read past them has seen every one that could.
        const expiresAt = refund.createdAt + REFUND_TX_TIMEOUT_S * 1000;
        ingestedPastExpiry = (await horizon.latestLedgerClosedAt()) > expiresAt;
      }
    } catch (err) {
      // Horizon down or erroring: say so instead of guessing either way. The
      // refund stays `submitted` and the next tick asks again.
      log.warn(
        {
          event: "refund.poll.horizon_error",
          refundId: refund.id,
          txHash,
          error: err instanceof Error ? err.message : String(err),
        },
        "could not check refund transaction on Horizon",
      );
      return;
    }

    if (!tx) {
      // `updatedAt` is the row's last write; for a `submitted` refund that is
      // the moment it was submitted (the submit route sets the status).
      if (now - refund.updatedAt < LinkService.REFUND_NOT_FOUND_TIMEOUT_MS) return;
      if (!ingestedPastExpiry) {
        log.warn(
          { event: "refund.poll.horizon_behind", refundId: refund.id, txHash },
          "Horizon has not read past the refund's time bounds yet; leaving it submitted",
        );
        return;
      }
      await this.settleRefund(refund, "failed", "not_found_on_ledger", log);
      return;
    }

    if (!tx.successful) {
      await this.settleRefund(refund, "failed", tx.resultCode ?? "transaction_failed", log);
      return;
    }

    // A transaction that succeeded has its payment; an empty list means this
    // Horizon has not caught up with it, which says nothing about a mismatch.
    if (payments.length === 0) {
      log.warn(
        { event: "refund.poll.payments_missing", refundId: refund.id, txHash },
        "Horizon returned no payments for a successful refund; asking again next tick",
      );
      return;
    }

    const mismatch = refundPaymentMismatch(refund, tx, payments);
    if (mismatch !== null) {
      log.error(
        { event: "refund.ledger_mismatch", refundId: refund.id, linkId: refund.linkId, txHash, mismatch },
        "refund transaction does not match the prepared refund",
      );
      await this.settleRefund(refund, "failed", "ledger_mismatch", log);
      return;
    }

    await this.settleRefund(refund, "confirmed", null, log);
  }

  /** Applies one terminal settlement, only if the refund is still `submitted`. */
  private async settleRefund(
    refund: Refund,
    status: "confirmed" | "failed",
    failureReason: string | null,
    log: Logger,
  ): Promise<void> {
    const moved = await this.deps.refunds!.transition(refund.id, "submitted", status, { failureReason });
    if (!moved) {
      log.debug(
        { event: "refund.settle.skipped", refundId: refund.id, status },
        "refund was already settled by another tick",
      );
      return;
    }
    log.info(
      {
        event: status === "confirmed" ? "refund.confirmed" : "refund.failed",
        refundId: refund.id,
        linkId: refund.linkId,
        txHash: refund.txHash,
        failureReason,
      },
      status === "confirmed" ? "refund confirmed on the ledger" : `refund failed: ${failureReason}`,
    );
    await this.fireRefundWebhook({ ...refund, status, failureReason }, log);
  }

  /**
   * `link.refunded` / `refund.failed` (issue 4.61). Only `settleRefund` calls
   * this, after its conditional transition out of `submitted` succeeded, so
   * each fires at most once per refund, across overlapping ticks and restarts.
   * An unsigned refund that expires never gets here. The payload's `txHash`
   * stays the payment's; the refund's own hash is `refundTxHash`.
   */
  private async fireRefundWebhook(refund: Refund, log: Logger): Promise<void> {
    try {
      const link = await this.deps.links.findById(refund.linkId);
      if (!link) return;
      const common = { refundId: refund.id, refundAmount: refund.amount };
      if (refund.status === "failed") {
        await this.fireWebhook(link, "refund.failed", { ...common, reason: refund.failureReason });
        return;
      }
      const summary = linkRefundSummary(
        await this.deps.links.listPaymentsForLink(link.id),
        await this.deps.refunds!.listByLink(link.id),
      );
      await this.fireWebhook(link, "link.refunded", {
        ...common,
        refundTxHash: refund.txHash ?? refund.unsignedTxHash,
        refundDestination: refund.destinationMuxedId
          ? muxedFor(refund.destination, refund.destinationMuxedId)
          : refund.destination,
        paymentTxHash: refund.paymentTxHash,
        refundedTotal: summary.refundedAmount,
        fullyRefunded: summary.fullyRefunded,
      });
    } catch (err) {
      // The refund is settled either way; a webhook that cannot be queued must
      // not make the settlement look like it failed.
      log.error(
        { event: "refund.webhook.failed", refundId: refund.id, linkId: refund.linkId, error: String(err) },
        "could not queue the refund webhook",
      );
    }
  }

  /** One link's share of {@link pollCashOuts}. Returns early rather than `continue`. */
  private async pollCashOutLink(
    link: PaymentLink,
    now: number,
    log: Logger,
    opts: ServiceCallOptions,
  ): Promise<void> {
    if (!link.offrampJobId) {
      // Should never happen going forward (triggerCashOut always sets it),
      // but a link like this can't ever resolve — same fate as a lost job.
      await this.markOffRampFailed(link, "job_state_lost");
      return;
    }
    // Per-job backoff: while the anchor is sick we don't re-ping it on every
    // tick. Skip links whose `next_try_at` is still in the future.
    const next = this.nextPollAtByLinkId.get(link.id);
    if (next !== undefined && now < next) return;

    const child = log.child({ linkId: link.id, jobId: link.offrampJobId });
    // Read before polling: status() persists any deposit instructions, so
    // "had none before this poll" is what makes the event fire once, and
    // it still does after a restart.
    const before = await this.deps.offrampState.getJob(link.offrampJobId).catch(() => null);
    // Blocked on the seller's anchor session (issue 4.16): nothing will
    // change until they re-authenticate, so skip without calling status().
    // Legacy rows with no seller/account cannot be checked and fall through.
    if (this.deps.hasLiveAnchorSession && before?.sellerId && before.account) {
      if (!(await this.deps.hasLiveAnchorSession({ sellerId: before.sellerId, account: before.account }, before.anchor))) {
        await this.blockOnAnchorAuth(link, child);
        return;
      }
      this.liftAnchorAuthBlock(link.id);
    } else if (this.anchorAuthBlockedLinkIds.has(link.id)) {
      // No session check available: stay blocked until re-auth clears it.
      return;
    }

    let job: OffRampJob;
    try {
      job = await (await this.offrampForJob(link.offrampJobId)).status(link.offrampJobId, { logger: child });
      if (job.transfer && !before?.transfer && !this.transferRequiredLogged.has(link.offrampJobId)) {
        this.transferRequiredLogged.add(link.offrampJobId);
        // Deliberately no memo/destination here: payment instructions stay
        // out of plaintext logs. The seller still signs; nothing is sent
        // from the server.
        child.info(
          {
            event: "cashout.transfer_required",
            linkId: link.id,
            jobId: link.offrampJobId,
            assetCode: job.transfer.asset.code,
            amount: job.transfer.amount,
          },
          "anchor published deposit instructions; seller must send the asset",
        );
      }
      // Successful poll clears any prior in-memory last_error + backoff + persisted poll error.
      this.lastPollErrorByLinkId.delete(link.id);
      this.consecutivePollErrorsByLinkId.delete(link.id);
      this.nextPollAtByLinkId.delete(link.id);
      if (link.offrampJobId) {
        await this.deps.offrampState.updateJob(link.offrampJobId, {
          lastPollError: null,
          lastPollErrorAt: null,
          lastPollReason: null,
        });
      }
    } catch (err) {
      if (err instanceof OffRampJobNotFoundError) {
        // The adapter has no state for this job id at all — not a transient
        // hiccup, it will never resolve on its own. Fail it out so the
        // seller has a path forward instead of silent purgatory forever.
        await this.markOffRampFailed(link, "job_state_lost");
        this.lastPollErrorByLinkId.delete(link.id);
        this.consecutivePollErrorsByLinkId.delete(link.id);
        this.nextPollAtByLinkId.delete(link.id);
        if (link.offrampJobId) {
          await this.deps.offrampState.updateJob(link.offrampJobId, {
            lastPollError: null,
            lastPollErrorAt: null,
            lastPollReason: null,
          });
        }
        return;
      }
      // The session expired between the check and the call (or no check is
      // wired): same handling, retrying would hit the same error.
      if (err instanceof AnchorAuthRequiredError) {
        await this.blockOnAnchorAuth(link, child);
        return;
      }
      // Classify the poll error into a sanitized, seller-safe reason and message.
      const { reason, message: safeMessage } = classifyPollError(err);
      if (link.offrampJobId) {
        await this.deps.offrampState.updateJob(link.offrampJobId, {
          lastPollError: safeMessage,
          lastPollErrorAt: Date.now(),
          lastPollReason: reason,
        });
      }
      const rawMessage = err instanceof Error ? err.message : String(err);
      this.lastPollErrorByLinkId.set(link.id, rawMessage);
      console.warn(`[offramp] poll failed for link ${link.id}: ${rawMessage}`);
      // Exponential backoff per job (in-memory). Capped so a long-lived
      // pending job doesn't end up wedged for hours.
      const prev = this.consecutivePollErrorsByLinkId.get(link.id) ?? 0;
      const next1 = Math.min(LinkService.POLL_BACKOFF_CAP_MS, LinkService.POLL_BACKOFF_BASE_MS * 2 ** prev);
      this.consecutivePollErrorsByLinkId.set(link.id, prev + 1);
      this.nextPollAtByLinkId.set(link.id, Date.now() + next1);
      return;
    }
// If the anchor returned transfer instructions and we haven't notified yet,
    // emit the offramp.transfer_required webhook now.
    // This handles the case where the transfer instructions arrive late (e.g. after review).
    // Some off-ramp implementations may return transfer instructions in status().
    const transfer = (job as unknown as Record<string, unknown>).transfer as WithdrawTransfer | undefined;
    if (transfer && link.offrampJobId) {
      const storedJob = await this.deps.offrampState.getJob(link.offrampJobId);
      if (storedJob && !storedJob.transferNotifiedAt) {
        await this.fireWebhook(link, "offramp.transfer_required", {
          transfer,
          jobId: link.offrampJobId,
        }, opts);
        await this.deps.offrampState.updateJob(link.offrampJobId, { transferNotifiedAt: Date.now() });
      }
    }

    if (job.status === "settled") {
      const from = link.status;
      link.status = "offramp_settled";
      link.offrampStatus = "settled";
      await this.deps.links.save(link);
      metrics.linkStatusTransitionsTotal.inc({ to: "offramp_settled" });
      this.observeSettlementDuration(link.id, "settled");
      child.info({ event: "link.transition", from, to: link.status }, "off-ramp settled");
      await this.fireWebhook(link, "offramp.settled", {
        targetCurrency: job.targetCurrency,
        targetAmount: job.targetAmount,
      }, opts);

      // Passive telemetry (issue #20, 3.8): effective_rate derived from the
      // anchor-reported amount_out at settlement, NOT the quoted rate — the
      // whole point of this dataset is measuring the spread between them.
      // Awaited (errors are swallowed inside recordTelemetry) rather than
      // fire-and-forget, so a slow store can't race past the write.
      {
        const existing = await this.deps.telemetry.get(`tel_${link.offrampJobId}`).catch(() => null);
        const quotedRate = existing?.quotedRate ?? job.rate;
        const sourceAmount = link.paidAmount ?? link.amount;
        // Both rates are TARGET per source (issue 5.21): quote.rate is
        // documented in that direction and every adapter now returns it so,
        // which is what makes this fee (quoted gross minus actual target,
        // in target units) and the summary's spread meaningful for real
        // anchors, not just the mock.
        const effectiveRate = String(Number(job.targetAmount) / Number(sourceAmount));
        const feeAmount = (Number(quotedRate) * Number(sourceAmount) - Number(job.targetAmount)).toFixed(6);
        await this.recordTelemetry(link.offrampJobId!, {
          quotedRate,
          settledAt: Date.now(),
          effectiveRate,
          feeAmount,
          status: "settled",
        });
      }
    } else if (job.status === "failed") {
      const from = link.status;
      link.status = "offramp_failed";
      link.offrampStatus = "failed";
      await this.deps.links.save(link);
      metrics.linkStatusTransitionsTotal.inc({ to: "offramp_failed" });
      this.observeSettlementDuration(link.id, "failed");
      child.info(
        { event: "link.transition", from, to: link.status, reason: job.reason },
        "off-ramp failed",
      );
      await this.fireWebhook(link, "offramp.failed", { reason: job.reason }, opts);

      await this.recordTelemetry(link.offrampJobId!, {
        status: "failed",
        failureReason: job.reason ?? null,
      });
    } else {
      // Still pending at the anchor. An `incomplete` job means the seller
      // never finished the anchor's window — without a timeout it would sit
      // in `offramp_pending` indefinitely. `createdAt` is the durable proxy
      // for "waiting since": it is written once at initiation, unlike
      // `updatedAt`, which every status poll refreshes.
      const stored = link.offrampJobId
        ? await this.deps.offrampState.getJob(link.offrampJobId).catch(() => null)
        : null;
      const timeoutMs = this.deps.interactiveTimeoutMs ?? LinkService.DEFAULT_INTERACTIVE_TIMEOUT_MS;
      if (stored?.externalStatus === "incomplete" && now - stored.createdAt > timeoutMs) {
        child.info(
          { event: "link.transition", from: link.status, reason: "interactive_abandoned" },
          "interactive anchor flow abandoned",
        );
        await this.markOffRampFailed(link, "interactive_abandoned");
      } else if (link.offrampStatus !== job.status) {
        link.offrampStatus = job.status;
        await this.deps.links.save(link);
        child.info(
          { event: "link.offramp_status.update", linkId: link.id, offrampStatus: job.status },
          "cash-out offrampStatus updated",
        );
      }
    }
  }

  /**
   * Passive off-ramp telemetry (issue #20, 3.8): best-effort read-merge-write
   * keyed by `tel_<jobId>` so quote/initiate/settle/fail all land on the same
   * row. Never throws — a telemetry blip must never block or fail a cash-out.
   */
  private async recordTelemetry(
    jobId: string,
    patch: Partial<OffRampTelemetryRow>,
  ): Promise<void> {
    try {
      const id = `tel_${jobId}`;
      const existing = await this.deps.telemetry.get(id);
      const base: OffRampTelemetryRow = existing ?? {
        id,
        anchorDomain: "unknown",
        corridor: "unknown",
        sellAsset: "unknown",
        sellAmount: "0",
        indicativeRate: null,
        quotedRate: "0",
        quotedAt: Date.now(),
        initiatedAt: null,
        settledAt: null,
        effectiveRate: null,
        feeAmount: null,
        status: "quoted",
        failureReason: null,
      };
      await this.deps.telemetry.upsert({ ...base, ...patch, id });
    } catch {
      // Telemetry is best-effort — never let it affect the cash-out path.
    }
  }

  private observeSettlementDuration(linkId: string, outcome: "settled" | "failed"): void {
    const startedAt = this.cashOutStartedAt.get(linkId);
    if (startedAt === undefined) return; // process restarted mid-cash-out — no sample
    this.cashOutStartedAt.delete(linkId);
    metrics.quoteToSettlementDurationSeconds.observe({ outcome }, (Date.now() - startedAt) / 1000);
  }

  /**
   * Record that a cash-out poll is blocked on the seller's anchor session
   * (issue 4.16): persist the typed reason, log and count once per blocked
   * episode, and drop any backoff so the first tick after re-auth polls
   * immediately. The link is not failed; the withdrawal is still alive at the
   * anchor.
   */
  private async blockOnAnchorAuth(link: PaymentLink, child: Logger): Promise<void> {
    // Every poll tick that finds the block counts, so the rate tracks how long sellers stay signed out.
    recordAnchorAuthRequired("poll");
    if (link.offrampJobId) {
      await this.deps.offrampState.updateJob(link.offrampJobId, {
        lastPollError: ANCHOR_AUTH_REQUIRED_POLL.message,
        lastPollErrorAt: Date.now(),
        lastPollReason: ANCHOR_AUTH_REQUIRED_POLL.reason,
      });
    }
    if (!this.anchorAuthBlockedLinkIds.has(link.id)) {
      this.anchorAuthBlockedLinkIds.add(link.id);
      metrics.offrampJobsAwaitingAnchorAuth.inc();
      child.info(
        { event: "cashout.poll.anchor_auth_required", linkId: link.id, jobId: link.offrampJobId },
        "cash-out poll blocked: seller anchor session required",
      );
    }
    this.nextPollAtByLinkId.delete(link.id);
    this.consecutivePollErrorsByLinkId.delete(link.id);
  }

  private liftAnchorAuthBlock(linkId: string): void {
    if (this.anchorAuthBlockedLinkIds.delete(linkId)) metrics.offrampJobsAwaitingAnchorAuth.dec();
  }

  /**
   * Called from `POST /seller/anchor-auth` once the seller has signed in
   * again: unblock their links so the next `pollCashOuts()` tick polls
   * immediately. Returns the number of links unblocked.
   */
  async clearAnchorAuthBlock(sellerId: string): Promise<number> {
    const pending = await this.deps.links.listByStatus("offramp_pending");
    let cleared = 0;
    for (const link of pending) {
      if (link.sellerId !== sellerId) continue;
      if (this.anchorAuthBlockedLinkIds.has(link.id)) {
        this.liftAnchorAuthBlock(link.id);
        cleared++;
      }
      this.nextPollAtByLinkId.delete(link.id);
      this.consecutivePollErrorsByLinkId.delete(link.id);
    }
    return cleared;
  }

  /**
   * Read the in-memory last poll error for a single link, if any.
   */
  lastPollErrorFor(linkId: string): string | null {
    return this.lastPollErrorByLinkId.get(linkId) ?? null;
  }

  /**
   * Returns the persisted poll error details for an offramp_pending link, or null.
   */
  async getOfframpPollStatus(link: PaymentLink): Promise<{ reason: string; message: string; at: number } | null> {
    if (link.status !== "offramp_pending" || !link.offrampJobId) return null;
    const job = await this.deps.offrampState.getJob(link.offrampJobId);
    if (!job || !job.lastPollReason || !job.lastPollError || !job.lastPollErrorAt) return null;
    return {
      reason: job.lastPollReason,
      message: job.lastPollError,
      at: job.lastPollErrorAt,
    };
  }

  /**
   * Snapshot of the anchor health probe + circuit breaker, surfaced by the
   * `/health` endpoint so a downed anchor is observable from operators (and
   * from the seller-facing dashboard in a follow-up).
   */
  healthSnapshot(): AnchorHealthSnapshot {
    return this.health.snapshot(this.anchorDomain);
  }

  /**
   * Every configured anchor's breaker snapshot, so `/health` can report them
   * side by side once more than one anchor exists (issue 3.23).
   */
  healthSnapshots(): AnchorHealthSnapshot[] {
    return this.health.snapshots();
  }

  /**
   * Boot-time repair: a link can be stuck in `offramp_pending` with a job id
   * that has no corresponding row in the off-ramp state store — the fallout
   * of the pre-fix in-memory Maps not surviving a restart. Nothing can recover
   * that lost job state, so move the link to `offramp_failed` (a domain-level
   * retryable state) instead of leaving it in permanent limbo.
   */
  async backfillLostOffRampJobs(): Promise<number> {
    const pending = await this.deps.links.listByStatus("offramp_pending");
    let fixed = 0;
    for (const link of pending) {
      const job = link.offrampJobId ? await this.deps.offrampState.getJob(link.offrampJobId) : null;
      if (job) continue;
      await this.markOffRampFailed(link, "job_state_lost");
      fixed++;
    }
    return fixed;
  }

  /**
   * On a retry (`offramp_failed` -> `offramp_pending`), confirm the previous
   * withdrawal really is terminal at the anchor so a slow anchor can never end
   * up with two live withdrawals for one payment. Returns the previous job id
   * when this is a retry, else null. A job with no stored state (the
   * `job_state_lost` repair) has nothing left to be live and may be retried.
   */
  private async assertPreviousWithdrawalTerminal(link: PaymentLink): Promise<string | null> {
    if (link.status !== "offramp_failed" || !link.offrampJobId) return null;
    const previous = await this.deps.offrampState.getJob(link.offrampJobId);
    if (previous && previous.status !== "failed") {
      throw new HttpError(409, "previous_withdrawal_active");
    }
    return link.offrampJobId;
  }

  private async markOffRampFailed(link: PaymentLink, reason: string): Promise<void> {
    if (!canTransition(link.status, "offramp_failed")) return;
    link.status = "offramp_failed";
    link.offrampStatus = "failed";
    await this.deps.links.save(link);
    await this.fireWebhook(link, "offramp.failed", { reason });
  }

  /**
   * Whether `amount` of the link asset can land on the buyer who paid
   * `paymentKey` (`<txHash>:<operationId>`). Runs `assertCanReceive` against
   * the recorded G-address, and resolves where the refund goes with
   * `resolveRefundDestination` (issue 2.14): the M-address the buyer paid from
   * when there was one, else the G-address.
   */
  async refundPreflight(
    linkId: string,
    paymentKey: string,
    amount: string,
    now = Date.now(),
  ): Promise<RefundPreflightResult> {
    const link = await this.deps.links.findById(linkId);
    if (!link) throw new HttpError(404, "not_found");

    const paymentId = parseRefundPaymentKey(paymentKey);
    if (!paymentId) throw new HttpError(400, "invalid_payment");

    const payments = await this.deps.links.listPaymentsForLink(linkId);
    const payment = payments.find(
      (row) => row.txHash === paymentId.txHash && row.operationId === paymentId.operationId,
    );
    if (!payment) throw new HttpError(404, "not_found");
    await this.expireUnsignedRefunds(payment.txHash, payment.operationId, now);

    const account = await this.loadRefundAccount(payment.payer);
    const resolution = resolveRefundDestination(
      { payer: payment.payer, payerMuxed: payment.payerMuxed ?? null },
      account.exists ? { data_attr: account.dataAttr } : null,
    );
    return checkRefundReceivingCapability(this.deps.rail, payment, link.asset, amount, resolution, account.dataAttr);
  }

  /**
   * Marks each of these rows `failed` / `expired_unsigned` if it is a
   * `prepared` refund whose transaction can no longer be submitted (issue
   * 4.59), and returns the rows as they are now. A prepared refund reserves its
   * amount (4.62), so every read that matters to a seller goes through here.
   *
   * The write is conditional on the row still being `prepared`: a submit that
   * got there first is never overwritten.
   */
  async expireStaleRefunds(rows: readonly Refund[], now = Date.now()): Promise<Refund[]> {
    const refunds = this.deps.refunds;
    if (!refunds) return [...rows];
    const current: Refund[] = [];
    for (const row of rows) {
      if (!isPreparedRefundExpired(row, now)) {
        current.push(row);
        continue;
      }
      const patch = { failureReason: "expired_unsigned" };
      if (await refunds.transition(row.id, "prepared", "failed", patch)) {
        current.push({ ...row, ...patch, status: "failed", updatedAt: now });
      } else {
        // Someone else moved it first; report what they wrote.
        current.push((await refunds.findById(row.id)) ?? row);
      }
    }
    return current;
  }

  /** A link's refunds, newest first, with the expired unsigned ones released. */
  async listLinkRefunds(linkId: string, now = Date.now()): Promise<Refund[]> {
    const refunds = this.deps.refunds;
    if (!refunds) return [];
    return this.expireStaleRefunds(await refunds.listByLink(linkId), now);
  }

  /** One payment's refunds, with the expired unsigned ones released. */
  async expireUnsignedRefunds(paymentTxHash: string, paymentOperationId: string, now = Date.now()): Promise<Refund[]> {
    const refunds = this.deps.refunds;
    if (!refunds) return [];
    return this.expireStaleRefunds(await refunds.listByPayment(paymentTxHash, paymentOperationId), now);
  }

  /**
   * Builds the unsigned transaction that refunds part or all of one payment
   * (issue 4.59). The server builds it, and not the browser, because only the
   * server knows how much is still refundable and where it has to go. It is
   * never signed here: the seller's wallet signs it.
   *
   * The caller has already checked that the link belongs to the seller.
   */
  async prepareRefund(linkId: string, input: PrepareRefundInput, now = Date.now()): Promise<PreparedRefund> {
    const refunds = this.deps.refunds;
    if (!refunds) throw new HttpError(501, "refunds_disabled");
    const link = await this.deps.links.findById(linkId);
    if (!link) throw new HttpError(404, "not_found");

    const paymentId = parseRefundPaymentKey(input.payment);
    if (!paymentId) throw new HttpError(400, "invalid_payment");
    const payments = await this.deps.links.listPaymentsForLink(linkId);
    const payment = payments.find(
      (row) => row.txHash === paymentId.txHash && row.operationId === paymentId.operationId,
    );
    if (!payment) throw new HttpError(404, "not_found");

    const memo = refundMemo(input, link.reference);

    // What the payment has left, after releasing what expired unsigned.
    const existing = await this.expireUnsignedRefunds(payment.txHash, payment.operationId, now);
    const refundable = refundableAmount(payment.amount, existing);
    const amount = input.amount.trim();
    const valid = validateRefundAmount(amount, refundable);
    if (!valid.ok) {
      if (valid.reason === "exceeds_refundable") throw new HttpError(409, "refund_exceeds_refundable", { refundable });
      throw new HttpError(400, "invalid_refund_amount", { reason: valid.reason });
    }
    const canonical = normalizeAmount(amount);

    // Can the money land there, and does the account want a memo (4.63)?
    const preflight = await this.refundPreflight(linkId, input.payment, canonical, now);
    if (!preflight.ok) {
      throw new HttpError(422, "refund_destination_cannot_receive", { reason: preflight.reason, message: preflight.message });
    }
    if (preflight.memoRequired && input.memo === undefined) {
      throw new HttpError(422, "refund_destination_cannot_receive", {
        reason: "memo_required",
        message: "The buyer's account requires a memo. Ask them for the correct deposit memo before sending the refund.",
      });
    }

    // The seller's sequence is read before the amount is reserved, so an
    // unreachable Horizon costs the payment nothing.
    const sequence = await this.loadAccountSequence(link.destination);

    // Built before the claim, so the row is stored with the hash of exactly
    // this transaction, and a build that fails reserves nothing.
    const maxTime = Math.floor(now / 1000) + REFUND_TX_TIMEOUT_S;
    const asset = link.asset.issuer === null ? Asset.native() : new Asset(link.asset.code, link.asset.issuer);
    const tx = new TransactionBuilder(new Account(link.destination, sequence), {
      fee: BASE_FEE,
      networkPassphrase: this.deps.stellar.networkPassphrase,
      // Fixed from `now`, so the row's expiry and the transaction's agree.
      timebounds: { minTime: 0, maxTime },
    })
      .addOperation(Operation.payment({ destination: preflight.destination, asset, amount: canonical }))
      .addMemo(memo.memo)
      .build();

    // A muxed destination is stored as its G-address and its id: the ledger
    // reports them separately.
    const destination = splitMuxed(preflight.destination);
    const refund: Refund = {
      id: newId("rfd"),
      linkId: link.id,
      sellerId: link.sellerId,
      paymentTxHash: payment.txHash,
      paymentOperationId: payment.operationId,
      destination: destination.account,
      destinationMuxedId: destination.muxedId,
      memo: memo.value,
      memoType: memo.type,
      amount: canonical,
      asset: link.asset,
      status: "prepared",
      unsignedTxHash: tx.hash().toString("hex"),
      txHash: null,
      failureReason: null,
      createdAt: now,
      updatedAt: now,
    };
    // Atomic (4.62): of two requests that together exceed the payment, one loses here.
    if (!(await refunds.claim(refund, payment.amount))) {
      const left = refundableAmount(payment.amount, await refunds.listByPayment(payment.txHash, payment.operationId));
      throw new HttpError(409, "refund_exceeds_refundable", { refundable: left });
    }

    return {
      refundId: refund.id,
      xdr: tx.toXDR(),
      networkPassphrase: this.deps.stellar.networkPassphrase,
      expiresAt: new Date(maxTime * 1000).toISOString(),
    };
  }

  private async loadAccountSequence(accountId: string): Promise<string> {
    if (this.deps.loadAccountSequence) return this.deps.loadAccountSequence(accountId);
    const server = new Horizon.Server(this.deps.stellar.horizonUrl);
    const loaded = await server.loadAccount(accountId);
    return loaded.sequenceNumber();
  }

  private async loadRefundAccount(accountId: string): Promise<RefundAccountSnapshot> {
    if (this.deps.loadRefundAccount) return this.deps.loadRefundAccount(accountId);
    const server = new Horizon.Server(this.deps.stellar.horizonUrl);
    try {
      const loaded = await server.loadAccount(accountId);
      const dataAttr = (loaded as { data_attr?: Record<string, string> }).data_attr ?? {};
      return { exists: true, dataAttr };
    } catch (err) {
      if (isNotFound(err)) return { exists: false, dataAttr: {} };
      throw err;
    }
  }

  private async fireWebhook(
    link: PaymentLink,
    event: string,
    extra: Record<string, unknown>,
    opts: ServiceCallOptions = {},
  ): Promise<void> {
    const hooks = await this.deps.webhooks.listBySeller(link.sellerId);
    if (hooks.length === 0) return;
    // Enqueue and return: event emission must never block a state transition,
    // and a crash between here and delivery no longer loses the event.
    await this.sender.enqueue(hooks, link.id, {
      event,
      data: {
        linkId: link.id,
        reference: link.reference,
        status: link.status,
        amount: link.amount,
        paidAmount: link.paidAmount,
        asset: link.asset,
        txHash: link.txHash,
        ...extra,
      },
    });
  }
}

/** MEMO_TEXT as a string, or null for any other memo type (id/hash/none). */
function memoText(memo: Memo): string | null {
  if (memo.type !== "text") return null;
  const v = memo.value;
  if (v === undefined || v === null) return null;
  return typeof v === "string" ? v : Buffer.from(v).toString("utf8");
}

export type HorizonPaymentReason =
  | "insufficient_balance"
  | "missing_trustline"
  | "price_moved"
  | "no_path"
  | "payment_rejected";

export function horizonPaymentReason(err: unknown): HorizonPaymentReason {
  const response = err as { response?: { data?: unknown } };
  const data = response.response?.data;
  const resultCodes =
    data && typeof data === "object" && "extras" in data
      ? (data as { extras?: { result_codes?: unknown } }).extras?.result_codes
      : undefined;
  const codes = resultCodes
    ? Object.values(resultCodes as Record<string, unknown>).flatMap((value) =>
        Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") :
          typeof value === "string" ? [value] : [],
      )
    : [];
  const upperCodes = codes.map((c) => c.toUpperCase());
  if (upperCodes.some((code) => code.includes("OVER_SOURCE_MAX"))) {
    return "price_moved";
  }
  if (upperCodes.some((code) => code.includes("TOO_FEW_OFFERS"))) {
    return "no_path";
  }
  if (upperCodes.some((code) => code.includes("UNDERFUNDED") || code.includes("LINE_FULL"))) {
    return "insufficient_balance";
  }
  if (upperCodes.some((code) => code.includes("NO_TRUST") || code.includes("NOT_AUTHORIZED"))) {
    return "missing_trustline";
  }
  return "payment_rejected";
}

/** The anchor's customer for this seller: always their own wallet. */
export function customerOf(seller: Seller): AnchorCustomer {
  return { sellerId: seller.id, account: seller.wallet };
}

/** Only the seller's wallet can open an anchor session, so this is theirs to fix. */
function anchorAuthRequired(route?: AnchorAuthRoute): HttpError {
  if (route) recordAnchorAuthRequired(route);
  return new HttpError(403, "anchor_auth_required");
}

/**
 * The client-facing outcome of a failed anchor call: 502 `anchor_error` with a
 * fixed, safe `message`. The anchor's own response body is third-party content
 * (it can be an HTML page, a stack trace, or an echo of the seller's KYC and
 * bank fields), so it goes to the server log only, truncated, and never into
 * the response or the stored idempotency record (issue 4.36).
 */
export function anchorFailure(err: unknown, log: Logger): HttpError {
  // The anchor refusing this seller's request (unsupported pair, KYC needed) is
  // the seller's to act on, so it is a 422 with the safe part of the anchor's
  // detail, not a 502 for an outage that did not happen (issue 3.29).
  if (isAnchorRejection(err)) {
    log.warn(
      { event: "anchor.rejected", sep: err.sep, op: err.op, statusCode: err.status, body: err.body },
      "anchor rejected the request",
    );
    return new HttpError(422, "offramp_rejected", {
      message: `The anchor declined this request (SEP-${err.sep} ${err.op}, HTTP ${err.status}).`,
      limits: {},
      availableTypes: [],
      ...anchorRejectionDetail(err),
    });
  }
  // The anchor refused a value the operator configured (SEP-12 type): not an
  // outage and not the seller's to fix, so say so apart from `anchor_error`.
  if (err instanceof AnchorConfigError) {
    log.error({ event: "anchor.config_error", setting: err.setting, value: err.value }, err.message);
    return new HttpError(502, "anchor_config_error", { message: err.message });
  }
  // The anchor does not declare the SEP this deployment needs (OFFRAMP_PROTOCOL,
  // a SEP-24-only anchor asked for SEP-6): the operator's to fix, and no retry helps.
  if (err instanceof AnchorCapabilityError) {
    log.error(
      { event: "anchor.config_error", setting: "capability", needed: err.needed, declared: err.declared },
      err.message,
    );
    return new HttpError(502, "anchor_config_error", { message: err.message });
  }
  if (err instanceof AnchorHttpError) {
    log.error(
      { event: "anchor.error", sep: err.sep, op: err.op, statusCode: err.status, body: err.body },
      "anchor returned an error",
    );
    return new HttpError(502, "anchor_error", { message: anchorErrorSummary(err) });
  }
  const detail = err instanceof Error ? err.message : String(err);
  log.error({ event: "anchor.error", error: truncateAnchorBody(detail) }, "anchor call failed");
  return new HttpError(502, "anchor_error", { message: "The anchor could not be reached or sent an unexpected response." });
}

/** A cash-out starts from `paid`, or retries from `offramp_failed`; the state machine decides. */
function assertCanCashOut(link: PaymentLink): void {
  if (!canTransition(link.status, "offramp_pending")) {
    throw new HttpError(409, `Link must be paid to cash out (is "${link.status}")`);
  }
}

/** The anchor refused what the seller asked for; tell them why, with the anchor's own limits. */
function offRampRejected(err: OffRampRejectedError): HttpError {
  return new HttpError(422, "offramp_rejected", {
    message: err.message,
    limits: err.limits,
    availableTypes: err.availableTypes,
  });
}

/** The most intermediate assets the protocol allows in a path payment. */
const MAX_PATH_ASSETS = 5;

/**
 * How much later than its quote a path payment may expire: room for the
 * wallet prompt and for clocks that disagree a little.
 */
const PATH_EXPIRY_GRACE_MS = 30_000;

/**
 * An SDK asset as an `AssetRef`. `getIssuer()` is typed as possibly-undefined
 * even on a non-native asset; it becomes null so that `assetEquals` compares
 * like with like and does not take an issued asset for native.
 */
function assetRefOf(asset: Asset): AssetRef {
  return asset.isNative() ? { code: "XLM", issuer: null } : { code: asset.getCode(), issuer: asset.getIssuer() ?? null };
}

/**
 * What a link still owes: its amount less what has been paid toward it, never
 * below zero. An underpaid link owes only this, which is why the submit check
 * and the path quote both start from it and not from `link.amount`.
 */
function outstandingAmount(link: Pick<PaymentLink, "amount" | "paidAmount">): string {
  const owed = toStroops(link.amount) - (link.paidAmount ? toStroops(link.paidAmount) : 0n);
  return fromStroops(owed > 0n ? owed : 0n);
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const ANCHOR_AUTH_REQUIRED_POLL = {
  reason: "anchor_auth_required",
  message: "Anchor session expired or required. Please reconnect your anchor session in settings.",
} as const;

export function classifyPollError(err: unknown): { reason: string; message: string } {
  if (err instanceof AnchorAuthRequiredError || (err instanceof Error && err.message.includes("anchor_auth_required"))) {
    return { ...ANCHOR_AUTH_REQUIRED_POLL };
  }
  const rawMsg = err instanceof Error ? err.message : String(err);
  if (rawMsg.toLowerCase().includes("circuit open")) {
    return {
      reason: "circuit_open",
      message: "Anchor calls are temporarily paused due to upstream service degradation. We will retry shortly.",
    };
  }
  if (
    rawMsg.includes("fetch failed") ||
    rawMsg.includes("ECONNREFUSED") ||
    rawMsg.includes("ECONNRESET") ||
    rawMsg.includes("ETIMEDOUT") ||
    rawMsg.includes("ENOTFOUND") ||
    rawMsg.includes("DNS") ||
    rawMsg.includes("timeout") ||
    rawMsg.includes("anchor down") ||
    rawMsg.includes("502") ||
    rawMsg.includes("503") ||
    rawMsg.includes("504") ||
    rawMsg.includes("anchor unavailable")
  ) {
    return {
      reason: "anchor_unreachable",
      message: "The anchor could not be reached. We will keep trying.",
    };
  }
  return {
    reason: "unknown",
    message: "A transient error occurred while checking cash-out status. We will keep trying.",
  };
}

/**
 * A withdrawType the caller chose that the anchor does not offer is the
 * caller's mistake, not an anchor outage: 400 with the anchor's own list, so
 * a client can re-render the picker — never the 502 a dead anchor gets
 * (issue 5.24). Only fires when the caller actually sent a type; the
 * operator-default and single-type paths keep their existing behavior.
 */
function throwIfUnknownWithdrawType(err: unknown, requested: string | undefined): void {
  if (
    requested &&
    err instanceof Sep6ValidationError &&
    err.availableTypes.length > 0 &&
    !err.availableTypes.includes(requested)
  ) {
    throw new HttpError(400, "unknown_withdraw_type", { availableTypes: err.availableTypes });
  }
}
