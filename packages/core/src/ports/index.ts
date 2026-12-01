import type { AssetRef, PaymentLink } from "../domain/payment-link";
import type { Refund, RefundStatus } from "../domain/refund";
import type { NormalizedPayment } from "../matching/match-payment";
import type { Logger } from "./logger";

export type { Logger } from "./logger";
export { NOOP_LOGGER } from "./logger";

// ---------------------------------------------------------------------------
// Settlement rail port
// ---------------------------------------------------------------------------
// Builds the payer-facing payment request. The Stellar adapter implements this
// with SEP-7; a different chain would implement it differently — the domain
// never sees chain-specific types.

export interface PaymentRequest {
  uri: string; // e.g. a SEP-7 web+stellar:pay URI
  destination: string;
  amount: string;
  asset: AssetRef;
  memo: string | null; // correlation reference echoed back on-chain; null in muxed mode
}

export interface RailPort {
  /** Build a payment request a wallet can fulfill. */
  buildRequest(input: {
    destination: string;
    amount: string;
    asset: AssetRef;
    reference: string;
    /** SEP-23 muxed id. When present, the rail encodes it into an M-address
     *  destination and omits the memo instead of using MEMO_TEXT correlation. */
    muxedId?: string | null;
    message?: string;
  }): PaymentRequest;

  /** Validate that a string is a usable destination address for this rail. */
  isValidDestination(address: string): boolean;

  /**
   * Throws `CannotReceiveError` if `account` cannot currently receive `asset` —
   * the account doesn't exist yet, or (for issued assets) has no trustline, an
   * unauthorized one, or one with insufficient limit headroom for `amount`
   * (or already at its limit if `amount` is omitted). Resolves silently if it can.
   * Implementations should cache a short TTL per (account, asset) so calling
   * this on every link creation stays cheap.
   */
  assertCanReceive(account: string, asset: AssetRef, amount?: string): Promise<void>;
}

export type CannotReceiveReason =
  | "account_not_found" // not yet created/funded on-chain
  | "no_trustline" // issued asset, no trustline established
  | "trustline_not_authorized" // trustline exists but the issuer froze/deauthorized it
  | "trustline_limit_exceeded"; // trustline exists but is already full

/** Raised by `RailPort.assertCanReceive`. `trustlineUri` (when present) is a
 *  rail-specific "fix it" deep link — e.g. a SEP-7 `tx` URI wrapping an unsigned
 *  changeTrust operation the seller's wallet can sign directly. */
export class CannotReceiveError extends Error {
  constructor(
    readonly reason: CannotReceiveReason,
    message: string,
    readonly trustlineUri?: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Settlement watcher port
// ---------------------------------------------------------------------------
// Pulls new incoming payments for an account since a cursor. Polling keeps the
// MVP restart-safe and simple; a streaming impl can satisfy the same port.

export interface WatcherPort {
  /** Most-recent paging token for an account, used to seed a fresh watch. */
  latestCursor(account: string): Promise<string | null>;

  /** Incoming payments to `account` strictly after `cursor`, oldest-first. */
  fetchSince(account: string, cursor: string, limit?: number): Promise<NormalizedPayment[]>;
}

// ---------------------------------------------------------------------------
// Off-ramp port  ← the seam this whole product is built around
// ---------------------------------------------------------------------------
// `seller_initiated`: the seller receives the stablecoin to their own wallet and
//   later triggers a cash-out. Custody stays at the edges. This is the MVP mode.
// `inline`: value is routed through the anchor mid-flight so the seller receives
//   local currency directly. This is what merchants want — and it is the mode that
//   puts you in the money-transmission / custody bucket. Do not enable it until a
//   licensed anchor relationship and a compliance story are real.
//
// Interface shape mirrors the Stellar SEP standards you'd wire underneath:
//   quote()    ~ SEP-38 (firm FX quote with an expiry; transfers in-flight rate risk)
//   initiate() ~ SEP-24 / SEP-31 (start a withdrawal/payout to local rails)
//   status()   ~ poll the transfer to settlement

/** Describes a single field the anchor needs before initiating a payout. */
export interface PayoutFieldDescriptor {
  /** Machine-readable field name, e.g. "dest", "dest_extra". */
  name: string;
  /** Human-readable label from the anchor, e.g. "Bank Account Number". */
  label: string;
  /** Optional longer explanation shown beneath the input. */
  description?: string;
  /** When true, the field may be omitted. */
  optional: boolean;
  /** If present, the field is a select/radio rather than a free-text input. */
  choices?: string[];
}

export type OffRampMode = "seller_initiated" | "inline";

/**
 * Whether a quote is a promise by the anchor or our own arithmetic (issue 3.22).
 *
 * `firm` — the anchor quoted it (SEP-38 POST /quote). The number is what the
 * seller receives unless the anchor breaks it.
 *
 * `indicative` — we computed it from a configured rate source plus the fees the
 * anchor published in /sep6/info. The anchor sets the final amount, so the
 * seller must be told the figure is an estimate before they commit, not after.
 */
export type OffRampQuoteKind = "firm" | "indicative";

export interface OffRampQuote {
  quoteId: string;
  sourceAsset: AssetRef;
  sourceAmount: string;
  targetCurrency: string; // ISO code, e.g. "NGN"
  targetAmount: string; // gross amount before fees
  /**
   * TARGET currency per 1 unit of source asset (issue 5.21): multiplying
   * `sourceAmount` by `rate` gives the gross target amount. This is the
   * direction the mock always used and the direction telemetry's effective
   * rate (`targetAmount / sourceAmount`) is measured in — SEP-38's `price`
   * is the OPPOSITE (sell units per buy unit), so adapters wrapping SEP-38
   * must invert it (see {@link targetPerSourceRate}) rather than pass it
   * through, or every spread computed against settlement is meaningless.
   */
  rate: string;
  expiresAt: number; // epoch ms — after this the quote is void
  fee: { amount: string; currency: string; source: "anchor" | "estimated" };
  netTargetAmount: string; // what the seller actually receives
  /**
   * Required, not optional: every adapter must state which kind of number it is
   * handing a seller, and the dashboard renders the disclaimer from it (3.22).
   */
  quoteKind: OffRampQuoteKind;
}

/**
 * One FX rate observation. The direction is stated once, here, because this
 * codebase has historically mixed two (issue 5.21): SEP-38's `price` is SOURCE
 * per TARGET, while {@link OffRampQuote.rate} is TARGET per SOURCE.
 */
export interface FxRate {
  /** TARGET units per 1 SOURCE unit. Multiply sourceAmount by this for the
   *  gross target amount. */
  rate: string;
  /** Where it came from, e.g. "sep38", "static", "https://anchor.example/rates".
   *  Logged and persisted; never assumed to be authoritative. */
  source: string;
  asOf: number; // epoch ms the rate was observed
  /** Epoch ms. A rate source must be willing to say when it stops being true —
   *  an open-ended rate is a guess wearing a timestamp. */
  expiresAt: number;
}

/**
 * Where an FX rate comes from when the anchor has no SEP-38 quote server.
 *
 * Real anchors overwhelmingly do not implement `ANCHOR_QUOTE_SERVER` (see
 * ROADMAP.md), and there is no standard alternative: the rate is the product's
 * unsolved problem, not a configuration detail. So it is a port — an anchor
 * integration plugs in here and nothing in the engine has to know which.
 *
 * Implementations must refuse rather than guess. A stale rate quoted as though
 * it were live is worse than no quote at all, because the seller commits to a
 * number the anchor never agreed to.
 */
export interface RateSourcePort {
  /**
   * Units of `targetCurrency` per 1 unit of `sourceAsset` (see {@link FxRate}).
   *
   * Throws when no rate is available, when the rate it holds has expired, or
   * when it is not configured for this anchor.
   */
  rate(input: {
    anchorDomain: string;
    sourceAsset: AssetRef;
    targetCurrency: string;
  }): Promise<FxRate>;
}

/** Thrown when a quote's expiresAt has passed or is unparsable (NaN). */
export class QuoteExpiredError extends Error {
  constructor(readonly quoteId: string) {
    super(`Quote ${quoteId} has expired`);
    this.name = "QuoteExpiredError";
  }
}

/**
 * Returns true when a quote is expired or has an unparsable expiresAt (NaN).
 * NaN comparisons always return false in JS, so we must guard explicitly.
 */
export function isQuoteExpired(quote: OffRampQuote, now: number = Date.now()): boolean {
  if (Number.isNaN(quote.expiresAt)) return true;
  return now >= quote.expiresAt;
}

/**
 * Convert a SEP-38 `price` (SELL units per BUY unit) into
 * {@link OffRampQuote.rate}'s direction (TARGET currency per 1 source unit),
 * as a fixed-precision string. 8 decimals: enough that round-tripping a
 * realistic FX price loses less than the 4-decimal amounts derived from it.
 * Throws on a non-positive or non-numeric price — a quote carrying one is
 * unusable and must fail at the adapter, not surface as rate "Infinity".
 */
export function targetPerSourceRate(sellPerBuyPrice: string): string {
  const p = Number(sellPerBuyPrice);
  if (!Number.isFinite(p) || p <= 0) {
    throw new Error(`Cannot derive a rate from SEP-38 price "${sellPerBuyPrice}"`);
  }
  return (1 / p).toFixed(8);
}

/** Where the seller wants their local-currency payout to land. */
export interface SellerPayoutRef {
  currency: string; // "NGN"
  // Opaque to the domain; an anchor adapter interprets these (bank/account,
  // routing, etc.). NOT identity/KYC data — that's `KycPort`, submitted once
  // per seller ahead of time, never derived from a cash-out request.
  fields: Record<string, string>;
}

export type OffRampJobStatus = "awaiting_transfer" | "pending" | "settled" | "failed";

export interface OffRampJob {
  jobId: string;
  linkId: string;
  status: OffRampJobStatus;
  targetCurrency: string;
  targetAmount: string;
  rate: string;
  reason?: string; // set when failed
  /**
   * Where the seller must send the asset, when the anchor published it only
   * after `initiate()` (e.g. once its own KYC review finished). Set only while
   * the anchor is waiting for that payment. Quay relays it; the seller's
   * wallet signs.
   */
  transfer?: WithdrawTransfer;
  needsSellerAction?: boolean;
}

/**
 * Who the anchor is dealing with: always the seller, identified by their own
 * wallet. An anchor learns a customer's identity from the Stellar account that
 * authenticated over SEP-10, so this is what keeps one seller's KYC and
 * withdrawals from landing on another's. Quay never authenticates to an anchor
 * as itself on a seller's behalf — the seller's wallet signs the challenge.
 */
export interface AnchorCustomer {
  sellerId: string;
  /** The seller's Stellar account (G…). The anchor's customer IS this account. */
  account: string;
}

/**
 * The seller has no live SEP-10 session with the anchor. Only their wallet can
 * create one, so nothing server-side can recover from this: the API maps it to
 * `403 anchor_auth_required` and the dashboard asks the seller to sign.
 */
export class AnchorAuthRequiredError extends Error {
  constructor(readonly anchorDomain: string) {
    super(`No active session with anchor ${anchorDomain}; the seller must sign in to it with their wallet`);
    this.name = "AnchorAuthRequiredError";
  }
}

/**
 * The anchor refused the request because of what the caller asked for (an amount
 * outside its published limits, an unsupported withdraw type), not because the
 * anchor is unhealthy. The API maps it to `422 offramp_rejected` and it must not
 * count towards the circuit breaker.
 */
export class OffRampRejectedError extends Error {
  constructor(
    message: string,
    /** The anchor's published amount limits, when it named them. */
    readonly limits: { minAmount?: number; maxAmount?: number } = {},
    /** Withdraw types the anchor would accept, when relevant. */
    readonly availableTypes: string[] = [],
  ) {
    super(message);
    this.name = "OffRampRejectedError";
  }
}

/**
 * The on-chain leg of a withdrawal: the seller sends `amount` of `asset` to the
 * anchor's account with this memo, signed by the seller's own wallet. Quay only
 * relays the instructions; it cannot send it, which is the point.
 */
export interface WithdrawTransfer {
  destination: string;
  amount: string;
  asset: AssetRef;
  memo: string | null;
  memoType: "text" | "id" | "hash" | null;
}

export type OffRampInitiation =
  | { kind: "fields"; jobId: string }
  | { kind: "interactive"; jobId: string; url: string }
  | { kind: "transfer"; jobId: string; transfer: WithdrawTransfer };

export interface OffRampPort {
  readonly mode: OffRampMode;
  quote(
    input: {
      linkId: string;
      sourceAsset: AssetRef;
      sourceAmount: string;
      targetCurrency: string;
      customer: AnchorCustomer;
      /**
       * SEP-6 withdrawal type the SELLER chose (`bank_account`, `cash`, …).
       * Which rail the money leaves on is their call, not the operator's:
       * adapters fall back to the operator-wide default (OFFRAMP_TYPE) only
       * when this is absent (issue 5.24).
       */
      withdrawType?: string;
    },
    opts?: { logger?: Logger },
  ): Promise<OffRampQuote>;
  initiate(
    input: { linkId: string; quoteId: string; payout: SellerPayoutRef; customer: AnchorCustomer },
    opts?: { logger?: Logger },
  ): Promise<OffRampInitiation>;
  /** Throws {@link OffRampJobNotFoundError} when `jobId` has no known state — a
   *  crash/redeploy wiped an in-memory-only implementation, or the id is bogus. */
  status(jobId: string, opts?: { logger?: Logger }): Promise<OffRampJob>;
  /**
   * Indicative prices for all available buy currencies — SEP-38 GET /prices.
   * Unauthenticated, no quote consumed. Used by the dashboard to show rates
   * before the seller commits to a firm quote (issue 3.5).
   * Optional: adapters that cannot provide indicative pricing may omit this.
   */
  indicativePrices?(input: {
    sourceAsset: AssetRef;
    sourceAmount: string;
  }): Promise<IndicativePrice[]>;
  /**
   * The withdrawal types the anchor offers for this asset and each type's
   * field descriptors — SEP-6 GET /info `types[].fields` for a real anchor, a
   * single fixed type for the mock. Drives the dynamic cash-out form (issue
   * #32) and its rail picker (issue 5.24) so the dashboard never hardcodes
   * bank fields or the rail.
   */
  offrampRequirements(assetCode: string, customer?: AnchorCustomer): Promise<OfframpRequirementTypes>;
}

/** One SEP-6 withdrawal type and the payout fields it needs (issue 5.24). */
export interface WithdrawTypeRequirements {
  /** The anchor's type name, e.g. `bank_account`, `cash`. */
  name: string;
  descriptors: PayoutFieldDescriptor[];
}

/** What {@link OffRampPort.offrampRequirements} returns: every offered type,
 *  plus the type to preselect — the operator default (OFFRAMP_TYPE) when it is
 *  actually offered, or the only type when there is exactly one, else null and
 *  the seller must choose. */
export interface OfframpRequirementTypes {
  types: WithdrawTypeRequirements[];
  defaultType: string | null;
}

/** One indicative price entry from SEP-38 GET /prices (issue 3.5). */
export interface IndicativePrice {
  /** ISO-4217 buy currency, e.g. "NGN". */
  targetCurrency: string;
  /** Indicative exchange rate: 1 sourceAsset unit = `price` targetCurrency units. */
  price: string;
  /** Delivery methods advertised by the anchor, e.g. ["WIRE"]. */
  deliveryMethods: string[];
}

/** Typed miss for {@link OffRampPort.status}, so callers (the cash-out poller)
 *  can tell "this job's state is genuinely gone" apart from a transient
 *  network/anchor error and act on it — see `OffRampStateRepository`. */
export class OffRampJobNotFoundError extends Error {
  constructor(readonly jobId: string) {
    super(`Unknown off-ramp job: ${jobId}`);
    this.name = "OffRampJobNotFoundError";
  }
}

/**
 * Thrown by every method of a deliberately disabled off-ramp adapter
 * (`OFFRAMP=none`), so routes can answer 501 rather than 500.
 *
 * Distinct from "the anchor is down", which is a 502 and is retried. This says
 * the deployment has no cash-out leg at all: sellers are paid directly on-chain
 * and move their own funds. Nothing about it is transient, so nothing should
 * retry it.
 */
export class OffRampDisabledError extends Error {
  constructor(operation: string) {
    super(
      `Off-ramp is disabled on this deployment (OFFRAMP=none); "${operation}" is unavailable. ` +
        "Payments settle directly to the seller's wallet.",
    );
    this.name = "OffRampDisabledError";
  }
}

/** Thrown when a pagination cursor is malformed or cannot be decoded. */
export class InvalidCursorError extends Error {
  constructor(message = "Invalid cursor") {
    super(message);
    this.name = "InvalidCursorError";
  }
}

// ---------------------------------------------------------------------------
// Off-ramp state persistence
// ---------------------------------------------------------------------------
// Quotes and jobs are money-adjacent state: a cash-out sits in `offramp_pending`
// for real seconds-to-days while an anchor settles it, so this cannot live only
// in an adapter's in-process Map — a restart must not strand the seller's money.

export interface StoredOffRampQuote {
  quoteId: string;
  linkId: string;
  /** SEP-6 withdraw type resolved at quote time. `initiate()` must reuse it —
   *  quoting for one rail and withdrawing on another is how a seller ends up
   *  paid at a rate that was never quoted for their actual payout method. */
  withdrawType?: string;
  sellAsset: AssetRef;
  sellAmount: string;
  buyCurrency: string;
  price: string;
  /** What the seller was shown at quote time. A later `quoteId` confirm replays
   *  these verbatim — it must never recompute them, or the job would record
   *  figures the seller never agreed to. Absent on rows saved before they were
   *  persisted; those cannot be confirmed by id. */
  quotedAmounts?: {
    /** OffRampQuote.rate — target per source, which is not always `price`. */
    rate: string;
    targetAmount: string;
    feeAmount: string;
    feeSource: "anchor" | "estimated";
    netTargetAmount: string;
    /** firm vs indicative, replayed on confirm-by-id so an indicative quote
     *  is never upgraded to "firm" on the way back to the seller. Rows saved
     *  before this field existed were all firm (no indicative path then). */
    quoteKind: OffRampQuoteKind;
  };
  expiresAt: number;
  createdAt: number;
}

export interface StoredOffRampJob {
  jobId: string;
  linkId: string;
  anchor: string; // which OffRampPort adapter owns this job, e.g. "mock" | "testanchor"
  /** Whose anchor session `status()` polls with. Null only on rows written
   *  before withdrawals were made per seller, when every job ran under one
   *  platform account that no seller session can read. */
  sellerId: string | null;
  account: string | null;
  targetCurrency: string;
  targetAmount: string;
  rate: string;
  status: OffRampJobStatus;
  externalStatus: string | null; // raw upstream status string, for debugging
  lastError: string | null;
  /** What was sold. Kept on the job (not looked up from the quote, which the job
   *  does not reference) so deposit instructions that arrive later can name the
   *  asset and fall back to the quoted amount. Absent on older rows. */
  sellAsset?: AssetRef | null;
  sellAmount?: string | null;
  /** Deposit instructions the anchor published after the withdraw call. */
  transfer?: WithdrawTransfer | null;
  lastPollError?: string | null;
  lastPollErrorAt?: number | null;
  lastPollReason?: string | null;
  /** When the offramp.transfer_required webhook was first sent for this job.
   *  Null means the transfer instructions haven't been surfaced yet; once set,
   *  the webhook is not re-fired on subsequent polls or restarts. */
  transferNotifiedAt: number | null;
  /** The seller's CLAIM of the on-chain transfer hash to the anchor. Unverified
   *  here; the reconciliation report checks it on Horizon. */
  sellerTxHash?: string | null;
  /** What the anchor's SEP-6 transaction reported (decimal strings, as sent). */
  amountIn?: string | null;
  amountFee?: string | null;
  stellarTransactionId?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OffRampStateRepository {
  saveQuote(quote: StoredOffRampQuote): Promise<void>;
  getQuote(quoteId: string): Promise<StoredOffRampQuote | null>;
  saveJob(job: StoredOffRampJob): Promise<void>;
  getJob(jobId: string): Promise<StoredOffRampJob | null>;
  updateJob(
    jobId: string,
    patch: Partial<Pick<StoredOffRampJob, "targetAmount" | "status" | "externalStatus" | "lastError" | "transfer" | "transferNotifiedAt" | "lastPollError" | "lastPollErrorAt" | "lastPollReason" | "sellerTxHash" | "amountIn" | "amountFee" | "stellarTransactionId">>,
  ): Promise<void>;
}

// ---------------------------------------------------------------------------
// Off-ramp telemetry port
// ---------------------------------------------------------------------------
// Passive, append-only dataset of cash-out progress. No product surface
// consumes it yet; it exists to accumulate the dataset — cheap to record now,
// impossible to backfill later. Writes must never block the cash-out path.

export type OffRampTelemetryStatus = "quoted" | "initiated" | "settled" | "failed";

export interface OffRampTelemetryRow {
  id: string;
  anchorDomain: string;
  corridor: string; // e.g. "USDC/NGN"
  sellAsset: string;
  sellAmount: string;
  /** In-memory mock/testanchor rate at quote time, if available. */
  indicativeRate: string | null;
  /** The firm rate returned by quote(). */
  quotedRate: string;
  quotedAt: number;
  initiatedAt: number | null;
  settledAt: number | null;
  /** Derived from the anchor-reported amount_out at settlement (NOT the quote). */
  effectiveRate: string | null;
  /** sell_amount minus the anchor-implied back-calculated sell equivalent. */
  feeAmount: string | null;
  status: OffRampTelemetryStatus;
  failureReason: string | null;
}

export interface OffRampTelemetrySummary {
  anchorDomain: string;
  corridor: string;
  count: number;
  settledCount: number;
  failedCount: number;
  /** p50 settlement latency in ms (null when no settled rows). */
  latencyP50Ms: number | null;
  /** p95 settlement latency in ms (null when no settled rows). */
  latencyP95Ms: number | null;
  /** mean of (quotedRate - effectiveRate) / quotedRate, as a fraction (null when no data). */
  meanSpread: number | null;
}

export interface OffRampTelemetryRepository {
  /** Point lookup by row id (`tel_<jobId>`); null when absent. */
  get(id: string): Promise<OffRampTelemetryRow | null>;
  upsert(row: OffRampTelemetryRow): Promise<void>;
  summary(): Promise<OffRampTelemetrySummary[]>;
  /** Anonymised dump — seller/link identities excluded — for CSV export. */
  all(): Promise<OffRampTelemetryRow[]>;
}

// ---------------------------------------------------------------------------
// KYC port (SEP-12)
// ---------------------------------------------------------------------------
// No real anchor will pay out against fabricated identity data, so this is
// modeled as its own lifecycle — separate from a cash-out request — keyed by
// seller, never by link: one seller can hold many links, but their identity
// is submitted once and reused. `seller_initiated` mode still needs it for
// the anchor's own compliance requirements, even though custody never moves
// through us.

export type KycStatus = "unsubmitted" | "NEEDS_INFO" | "PROCESSING" | "ACCEPTED" | "REJECTED";

export interface KycFieldSpec {
  name: string; // e.g. "first_name"
  type: string; // anchor-defined: "string" | "date" | "binary" | "number" | ...
  description?: string;
  optional: boolean;
  choices?: string[];
}

export interface KycRecord {
  sellerId: string;
  /** The anchor this record is about (its home domain). `customerId`, `status`
   *  and `requiredFields` are that anchor's decision; `"legacy"` marks a row
   *  that predates per-anchor keys and could not be attributed. */
  anchorDomain: string;
  /** The SEP-12 customer `type` this record was read under (`ANCHOR_KYC_TYPE`),
   *  or null/absent when none is used. One customer can hold a different status
   *  per type, so it is part of the record's key: a status for one type is
   *  never read as another's. */
  type?: string | null;
  /** The Stellar account the anchor's customer record belongs to. A stored
   *  `customerId` is only reused while this still matches the seller's wallet;
   *  null on rows written when every seller shared the platform's account. */
  account: string | null;
  /** Anchor-assigned customer id, once one exists — reused on later GET/PUT
   *  calls instead of re-resolving by account, per SEP-12. */
  customerId: string | null;
  status: KycStatus;
  /** Latest field requirements discovered from the anchor. Empty once ACCEPTED. */
  requiredFields: KycFieldSpec[];
  /** Values we have on file for this seller. PII — never log, never put on a
   *  webhook payload or a `/links` response; encrypted at rest by the repo. */
  providedFields: Record<string, string>;
  /** Per-field status from the anchor's `provided_fields` (SEP-12). */
  providedFieldStatus: ProvidedFieldStatus[];
  /** Field names (not values) sent to the anchor in the last submission. */
  sentFields: string[];
  /** SHA-256 hash of the per-seller SEP-12 callback endpoint token. */
  callbackTokenHash?: string | null;
  /** Anchor's status/rejection message, verbatim. */
  message: string | null;
  lastSyncedAt: number | null;
  updatedAt: number;
}

export interface ProvidedFieldStatus {
  name: string;
  /** The anchor's status for this field: "ACCEPTED", "REJECTED", "NEEDS_INFO", etc. */
  status: string | null;
  /** Any error message from the anchor for this field. */
  error: string | null;
}

/** Thrown by {@link KycPort.submit} when required fields are missing, naming
 *  exactly which ones — the API layer maps this to `422 kyc_required`. */
export class KycRequiredError extends Error {
  constructor(readonly missingFields: string[]) {
    super(`Missing required KYC fields: ${missingFields.join(", ")}`);
    this.name = "KycRequiredError";
  }
}

export interface KycStatusOptions {
  /**
   * Maximum acceptable age (ms) of a cached KYC record.
   * If provided and the stored record's `lastSyncedAt` is within `maxAgeMs`
   * (and its account matches `customer.account`), implementations may return
   * the cached record without querying the anchor.
   */
  maxAgeMs?: number;
}

export interface KycUploadFile {
  name: string;
  blob: Blob;
  filename: string;
}

export interface KycPort {
  /** Refreshes from the anchor (if applicable) and persists the result.
   *  Throws {@link AnchorAuthRequiredError} without a live anchor session. */
  status(customer: AnchorCustomer, opts?: KycStatusOptions): Promise<KycRecord>;
  /** Submits/updates fields. Throws {@link KycRequiredError} if a required
   *  field is still missing after merging with what's already on file. */
  submit(customer: AnchorCustomer, fields: Record<string, string>): Promise<KycRecord>;
  /** Submits binary/file fields directly to the anchor via multipart/form-data.
   *  Never persists binary file data. */
  submitFiles(customer: AnchorCustomer, files: KycUploadFile[]): Promise<KycRecord>;
  /** The SEP-12 type the next call will use for this customer, or null for none.
   *  Lets a wrapper look up the same stored record the call will read. */
  resolveType?(customer: AnchorCustomer): Promise<string | null>;
}

/** Persistence for `KycRecord`, keyed by (seller, anchor, type): SEP-12 state belongs
 *  to one anchor, so two anchors never share or overwrite a record.
 *  `providedFields` is PII and must be encrypted at rest by the implementation. */
export interface KycRepository {
  /** `type` is the SEP-12 customer type; omitted/null reads the untyped record. */
  get(sellerId: string, anchorDomain: string, type?: string | null): Promise<KycRecord | null>;
  getByCallbackTokenHash(tokenHash: string): Promise<KycRecord | null>;
  save(record: KycRecord): Promise<void>;
  /** Removes the seller's records (every type) for one anchor, or for every anchor when omitted. */
  delete(sellerId: string, anchorDomain?: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// KYC Consent port
// ---------------------------------------------------------------------------
// Records which fields a seller agreed to share with which anchor, when, and
// whether that consent has been revoked. No PII values — only field names
// from the SEP-9 catalogue.

export interface KycConsent {
  id: string;
  sellerId: string;
  anchorDomain: string;
  fields: string[]; // SEP-9 field names
  grantedAt: number;
  revokedAt: number | null;
  grantedVia: "session";
  noticeVersion: string;
}

/** Thrown when a seller has no active consent covering the fields an anchor requests. */
export class ConsentRequiredError extends Error {
  constructor(
    readonly anchorDomain: string,
    readonly missingFields: string[],
  ) {
    super(`Consent required for anchor ${anchorDomain} for fields: ${missingFields.join(", ")}`);
    this.name = "ConsentRequiredError";
  }
}

export interface KycConsentRepository {
  /** Grant or update consent for a seller/anchor pair. */
  grant(consent: Omit<KycConsent, "id">): Promise<KycConsent>;
  /** Get the active (unrevoked) consent for a seller/anchor pair, if any. */
  active(sellerId: string, anchorDomain: string): Promise<KycConsent | null>;
  /** Revoke the active consent for a seller/anchor pair. */
  revoke(sellerId: string, anchorDomain: string): Promise<void>;
  /** List all consents (active and revoked) for a seller. */
  list(sellerId: string): Promise<KycConsent[]>;
}

// ---------------------------------------------------------------------------
// SEP-24 prefill consent
// ---------------------------------------------------------------------------
// Which of the seller's stored SEP-9 values they agreed to hand to which anchor
// so its hosted SEP-24 form opens pre-filled (issue 3.17). Separate from
// {@link KycConsent}, which covers what Quay posts to the anchor's SEP-12
// endpoint: this is what goes in the interactive request. Names only, never
// values; off until the seller turns a field on.

export interface PrefillConsent {
  sellerId: string;
  anchorDomain: string;
  /** SEP-9 field names the seller agreed to share. Never empty on a stored consent. */
  fields: string[];
  grantedAt: number;
}

export interface PrefillConsentRepository {
  get(sellerId: string, anchorDomain: string): Promise<PrefillConsent | null>;
  /** Replaces the consented fields. An empty list withdraws consent (deletes the row) and returns null. */
  set(sellerId: string, anchorDomain: string, fields: string[], now?: number): Promise<PrefillConsent | null>;
  list(sellerId: string): Promise<PrefillConsent[]>;
}

// ---------------------------------------------------------------------------
// Anchor sessions (SEP-10, per seller)
// ---------------------------------------------------------------------------
// The JWT an anchor issued to a seller's own wallet. It lets Quay read and
// update that seller's KYC and start withdrawals at the anchor; it cannot move
// funds — every on-chain leg is still signed by the seller's wallet.

export interface AnchorSession {
  sellerId: string;
  anchorDomain: string;
  account: string;
  /** Bearer credential. Encrypted at rest by the repository; never logged. */
  token: string;
  expiresAt: number; // epoch ms
  createdAt: number;
}

export interface AnchorSessionRepository {
  get(sellerId: string, anchorDomain: string): Promise<AnchorSession | null>;
  save(session: AnchorSession): Promise<void>;
  delete(sellerId: string, anchorDomain: string): Promise<void>;
  deleteAllForSeller(sellerId: string): Promise<number>;
  sweepExpired(now: number, graceMs: number): Promise<number>;
}

// ---------------------------------------------------------------------------
// Repository ports
// ---------------------------------------------------------------------------

export interface CreateLinkInput {
  id: string;
  reference: string;
  sellerId: string;
  destination: string;
  muxedId: string | null;
  title: string;
  amount: string;
  asset: AssetRef;
  expiresAt: number | null;
  /** When true this row was created by the demo seed script. */
  isDemo?: boolean;
}

/** One incoming payment recorded against a link — the authoritative ledger
 *  row cumulative accounting sums over (issue 1.4). Unique on
 *  `(txHash, operationId)`, not `txHash` alone (issue 4.11): a transaction
 *  can carry more than one payment operation to the same link (a split
 *  payment), and each must be recorded, not dropped as a false duplicate of
 *  the other. A reprocessed *operation* still never double-counts. */
export interface LinkPaymentRecord {
  linkId: string;
  txHash: string;
  /** The chain's per-operation identifier (Horizon's `pagingToken`). */
  operationId: string;
  payer: string;
  /** The payer's M-address when the payment was sent from one (issue 2.14);
   *  `payer` is the G-address under it. Null or absent otherwise. */
  payerMuxed?: string | null;
  amount: string;
  asset: AssetRef;
  /** Ledger sequence the payment settled in. */
  ledger: number;
  createdAt: number;
  /**
   * The source side of a path payment — what the payer actually spent to
   * deliver `amount` of `asset` (issue 4.66). Absent/null for a plain payment,
   * and for every row written before these columns existed.
   */
  sourceAsset?: AssetRef | null;
  sourceAmount?: string | null;
}

export interface LinkRepository {
  create(input: CreateLinkInput): Promise<PaymentLink>;
  findById(id: string): Promise<PaymentLink | null>;
  findByReference(reference: string): Promise<PaymentLink | null>;
  listBySeller(sellerId: string): Promise<PaymentLink[]>;
  /** All links currently in a given status (used by the cash-out poller). */
  listByStatus(status: PaymentLink["status"]): Promise<PaymentLink[]>;
  /** Distinct destination addresses that currently have at least one active link. */
  activeDestinations(): Promise<string[]>;
  /** Active (or underpaid) links whose value lands in `destination`. */
  openLinksForDestination(destination: string): Promise<PaymentLink[]>;
  save(link: PaymentLink): Promise<void>;
  /** Append a payment to the link's ledger. A duplicate `(txHash, operationId)`
   *  is a no-op — cumulative accounting must never double-count a reprocessed
   *  operation. Two *different* operations that happen to share a `txHash`
   *  (a split payment) are two rows, not one (issue 4.11). */
  recordPayment(payment: LinkPaymentRecord): Promise<void>;
  /** Sum of every payment ever recorded for this link, as a decimal string
   *  ("0" if none). The authoritative source `paidAmount` is cached from. */
  sumPaymentsForLink(linkId: string): Promise<string>;
  /** Ledger a recorded payment settled in; null if the tx isn't on the ledger
   *  table, or predates the column. */
  paymentLedger(txHash: string): Promise<number | null>;
  /**
   * Atomically claims a link for cash-out by transitioning its status from one of
   * `allowedStatuses` to `offramp_pending`. Returns `true` if the transition
   * succeeded, or `false` if the link does not exist or its current status was not
   * in `allowedStatuses`.
   */
  claimForCashOut(id: string, allowedStatuses: Array<PaymentLink["status"]>): Promise<boolean>;
  /**
   * Releases a cash-out claim by transitioning status from `offramp_pending` back to
   * `restoreStatus`, only if the status is still `offramp_pending`.
   */
  releaseCashOutClaim(id: string, restoreStatus: PaymentLink["status"]): Promise<void>;
  /**
   * Every payment recorded against the link, oldest first (issue 4.58): a
   * split-payment link has one row per payer, and each is refunded on its own.
   */
  listPaymentsForLink(linkId: string): Promise<LinkPaymentRecord[]>;
}

/** The fields of a refund that change after it is created (issue 4.58). */
export type RefundPatch = Partial<Pick<Refund, "status" | "txHash" | "failureReason">>;

/**
 * Persistence for refunds (issue 4.58). Lists are newest first.
 */
export interface RefundRepository {
  create(refund: Refund): Promise<void>;
  /**
   * Stores `refund` only if its payment still has that much left to refund
   * (issue 4.62): `paymentAmount` minus every refund of the same payment that
   * has not failed must be at least `refund.amount`, compared in stroops.
   * The check and the insert are one atomic step, so of two claims that
   * together exceed the payment exactly one is stored. Returns false, and
   * stores nothing, when the claim loses.
   */
  claim(refund: Refund, paymentAmount: string): Promise<boolean>;
  findById(id: string): Promise<Refund | null>;
  listByLink(linkId: string): Promise<Refund[]>;
  listByPayment(paymentTxHash: string, paymentOperationId: string): Promise<Refund[]>;
  listByStatus(status: RefundStatus): Promise<Refund[]>;
  /** Applies the patch and bumps `updatedAt`; returns the updated refund, or null if unknown. */
  update(id: string, patch: RefundPatch): Promise<Refund | null>;
  /**
   * Atomically moves a refund from `from` to `to` and applies the patch, but
   * only while its stored status is still `from`. Returns false when it had
   * already moved (or is unknown), so two writers that read the same row, an
   * expiry and a submit for example, cannot overwrite each other. Throws on a
   * transition the refund state machine does not allow.
   */
  transition(
    id: string,
    from: RefundStatus,
    to: RefundStatus,
    patch?: Pick<RefundPatch, "txHash" | "failureReason">,
  ): Promise<boolean>;
}

/**
 * Where a stored profile value came from. `seller` means the seller typed it;
 * `migrated_from_seller_kyc` means it was lifted from the older single-blob
 * `seller_kyc` row (issue 4.23). Anchor-echoed values are never written here.
 */
export type ProfileFieldSource = "seller" | "migrated_from_seller_kyc";

/** One anchor-independent identity value the seller owns (issue 4.23). */
export interface ProfileField {
  /** Canonical SEP-9 field name (aliases are normalised on write). */
  field: string;
  /** PII. Encrypted at rest; never log it or put it on a webhook. */
  value: string;
  source: ProfileFieldSource;
  /** Epoch ms of the last change to `value`. Unchanged by a re-save of the same value. */
  updatedAt: number;
}

/** Thrown when a field cannot be stored: not a SEP-9 field, or binary-typed. */
export class ProfileFieldRejectedError extends Error {
  constructor(
    readonly field: string,
    readonly reason: "unknown_field" | "binary_field",
  ) {
    super(
      reason === "unknown_field"
        ? `"${field}" is not a SEP-9 field`
        : `"${field}" is a binary field; binary data is never persisted`,
    );
    this.name = "ProfileFieldRejectedError";
  }
}

/**
 * The seller's reusable, anchor-independent profile: one encrypted value per
 * (seller, SEP-9 field). Distinct from {@link KycRepository}, which holds the
 * anchor's view of the seller.
 */
export interface SellerProfileRepository {
  /** Every stored field for the seller, ordered by field name. */
  list(sellerId: string): Promise<ProfileField[]>;
  /**
   * Insert or update fields. Only bumps `updatedAt` (and `source`) for fields
   * whose value actually changed. Throws {@link ProfileFieldRejectedError}
   * before writing anything if any field is unknown or binary-typed.
   */
  upsert(sellerId: string, fields: Record<string, string>, source: ProfileFieldSource): Promise<void>;
  /** Delete the named fields (canonical names or aliases). Missing ones are ignored. */
  remove(sellerId: string, fields: string[]): Promise<void>;
  /** Delete everything stored for the seller. */
  removeAll(sellerId: string): Promise<void>;
}

export type SellerProfileKind = "individual" | "organization";

export interface Seller {
  id: string;
  name: string;
  wallet: string;
  profileKind: SellerProfileKind;
  /**
   * The seller's last-used payout destination fields (e.g. bank account).
   * Null until the seller completes their first cash-out. Treated as
   * sensitive — never logged or included in webhook payloads.
   */
  payoutFields: Record<string, string> | null;
  /** Timestamp (epoch ms) of the seller's most recent activity. */
  lastActiveAt?: number | null;
  createdAt: number;
}

export interface SellerRepository {
  /**
   * There is deliberately no getDefault(). A seller comes from the
   * authenticated context or the request fails (issue #41): a global "the
   * seller" is what let one tenant read and act on another tenant's objects.
   */
  findById(id: string): Promise<Seller | null>;
  findByWallet(wallet: string): Promise<Seller | null>;
  /** Wallet-native signup: SEP-10 proved control of `wallet`, so it IS the identity.
   *  Idempotent — returns the existing seller if one is already registered for it. */
  createIfAbsent(wallet: string): Promise<Seller>;
  /** Persist the seller's last-used payout destination fields for reuse on the
   *  next cash-out (issue #32). Sensitive — never logged or webhook'd. */
  savePayoutFields(sellerId: string, fields: Record<string, string>): Promise<void>;
  /** Update last active timestamp with hourly throttling. */
  touchLastActive?(sellerId: string, now?: number, throttleMs?: number): Promise<void>;
  /** Select the kind of reusable KYC profile this merchant needs. */
  saveProfileKind(sellerId: string, kind: SellerProfileKind): Promise<void>;
}

/**
 * A registered webhook endpoint.
 *
 * The signing secret is never stored in plaintext — only `secretEncrypted`
 * (reversible, AES-256-GCM; the platform must be able to decrypt it to sign
 * outgoing deliveries) plus `secretLast4` for display. API routes must never
 * serialize `secretEncrypted` / `previousSecretEncrypted` in a response; the
 * raw secret is only ever returned once, directly from `create`/`rotateSecret`,
 * before it's encrypted for storage.
 */
export interface Webhook {
  id: string;
  sellerId: string;
  url: string;
  secretEncrypted: string;
  secretLast4: string;
  /** Set during the 24h post-rotation overlap window; null otherwise. */
  previousSecretEncrypted: string | null;
  previousSecretLast4: string | null;
  previousSecretExpiresAt: number | null;
  deletedAt: number | null;
  createdAt: number;
}

/** Fields safe to return from any API route — never includes secret material. */
export type PublicWebhook = Omit<Webhook, "secretEncrypted" | "previousSecretEncrypted">;

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  linkId: string | null;
  event: string;
  /** Which attempt number (1-based). */
  attempt: number;
  /** ID of the queue entry this delivery belongs to. Null for rows written
   *  before the durable queue existed. */
  queueEntryId: string | null;
  statusCode: number | null;
  ok: boolean;
  error: string | null;
  createdAt: number;
}

/** Lifecycle status of a queue entry. */
export type WebhookQueueStatus = "pending" | "claimed" | "delivered" | "dead";

/**
 * One row in webhook_queue — the durable representation of a pending delivery.
 * Immutable fields are set at enqueue time; mutable fields are updated by the
 * worker after each attempt.
 */
export interface WebhookQueueEntry {
  id: string;
  webhookId: string;
  linkId: string | null;
  event: string;
  /** The signed JSON body, serialised once at enqueue time. */
  payload: string;
  attempts: number;
  nextAttemptAt: number; // epoch ms
  status: WebhookQueueStatus;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface WebhookRepository {
  create(input: { sellerId: string; url: string; secret: string }): Promise<Webhook>;
  /** Active (non-deleted) webhooks for a seller. Used for both dispatch and listing. */
  listBySeller(sellerId: string): Promise<Webhook[]>;
  /** Scoped to the owning seller to prevent cross-tenant access (IDOR). */
  getById(id: string, sellerId: string, opts?: { includeDeleted?: boolean }): Promise<Webhook | null>;
  /**
   * Unscoped lookup by id. Only for the delivery worker, which runs outside any
   * request and therefore has no seller context; never reachable from a route.
   */
  findWebhookById(id: string): Promise<Webhook | null>;
  /**
   * Rotates the signing secret. The previous secret remains valid for
   * `overlapMs` so in-flight receivers can be redeployed without dropping
   * events (see WebhookSender, which signs with both during the overlap).
   */
  rotateSecret(id: string, sellerId: string, newSecret: string, overlapMs: number): Promise<Webhook | null>;
  /** Soft delete — keeps delivery history browsable after removal. */
  softDelete(id: string, sellerId: string): Promise<boolean>;
  recordDelivery(d: Omit<WebhookDelivery, "id" | "createdAt"> & { createdAt?: number }): Promise<void>;
  listDeliveries(
    webhookId: string,
    sellerId: string,
    opts: { limit: number; cursor?: string | null },
  ): Promise<{ deliveries: WebhookDelivery[]; nextCursor: string | null }>;

  // --- Queue operations ---
  /** Insert a new pending queue entry. */
  enqueue(entry: Omit<WebhookQueueEntry, "attempts" | "status" | "lastStatusCode" | "lastError" | "updatedAt">): Promise<WebhookQueueEntry>;
  /**
   * Atomically claim up to `limit` rows that are due for delivery.
   * "Due" means status = 'pending' AND next_attempt_at <= now.
   * Returns only the rows successfully claimed by this process (status → 'claimed').
   */
  claimDue(now: number, limit: number): Promise<WebhookQueueEntry[]>;
  /** Persist the result of one delivery attempt onto the queue entry. */
  updateQueueEntry(
    id: string,
    patch: Pick<WebhookQueueEntry, "status" | "attempts" | "nextAttemptAt" | "lastStatusCode" | "lastError">,
  ): Promise<void>;
  /** Look up a single queue entry by id (for replay). */
  findQueueEntry(id: string): Promise<WebhookQueueEntry | null>;
  /**
   * Return rows stuck in 'claimed' since before `claimedBefore` to 'pending'.
   * A worker that dies mid-delivery leaves its claim behind; without this the
   * row is never due again and the event is silently lost — the exact failure
   * the durable queue exists to prevent. Returns how many rows were released.
   */
  reclaimStale(claimedBefore: number): Promise<number>;
  /** Rows still awaiting delivery (pending or claimed). Feeds the queue-depth gauge. */
  countPending(): Promise<number>;
  listDeliveriesByLinkId(linkId: string): Promise<WebhookDelivery[]>;
}

/**
 * Watcher bookkeeping: per-account cursor + processed-payment ledger for
 * idempotency.
 *
 * Keyed by operation, not transaction (issue 4.11): a Stellar transaction can
 * carry up to 100 operations, and a payment is one operation, not the whole
 * transaction. `operationId` is the chain's per-operation identifier (Horizon's
 * `pagingToken` for Stellar) — two payment operations sharing one `txHash`
 * (a split payment, or a batch that happens to pay two different watched
 * destinations) must dedupe independently, not collide on the shared hash.
 */
export interface WatcherStateRepository {
  getCursor(account: string): Promise<string | null>;
  setCursor(account: string, cursor: string): Promise<void>;
  isProcessed(txHash: string, operationId: string): Promise<boolean>;
  markProcessed(txHash: string, operationId: string, linkId: string | null): Promise<void>;
}

/** Session-JWT revocation, keyed by the token's own `jti` — logout and
 *  compromise both work by revoking a specific token id, not by invalidating
 *  every session for a seller. */
export interface TokenRevocationRepository {
  /** `expiresAt` (epoch seconds) mirrors the token's own `exp`, so expired
   *  revocation rows can be swept without ever affecting still-valid tokens. */
  revoke(jti: string, expiresAt: number): Promise<void>;
  isRevoked(jti: string): Promise<boolean>;
  /** Deletes revocation rows whose token would already fail verification on
   *  expiry alone — safe to call opportunistically, no correctness impact. */
  sweepExpired(now: number): Promise<void>;
}

/**
 * Single-use tracking for SEP-10 challenge transactions, keyed by the
 * challenge's own tx hash. With more than one API instance, an in-memory
 * implementation only enforces "used once per process" — the same signed
 * challenge can be redeemed once on every instance inside its validity
 * window, minting one session per instance from a single signature. A
 * Redis-backed implementation (`SET NX` or equivalent) closes that gap by
 * sharing the claim across instances.
 */
export interface UsedChallengeStore {
  /**
   * Atomically claims `hash` as used, valid until `expiresAt` (epoch
   * seconds — the challenge's own timebound, so a claim never outlives the
   * challenge it guards). Returns `true` when this call is the first to
   * claim it (redemption proceeds), `false` when it was already claimed
   * (the caller must reject the redemption). Must not have a check-then-set
   * race between two concurrent callers claiming the same hash.
   */
  claim(hash: string, expiresAt: number): Promise<boolean>;
}
