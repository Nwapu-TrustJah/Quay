import type {
  AssetRef,
  KycFieldSpec,
  KycStatus,
  LinkRefundSummary,
  OffRampQuote,
  PaymentLink,
  PaymentRequest,
  PayoutFieldDescriptor,
  Refund,
  WithdrawTransfer,
} from "@checkout/core";

export type { OffRampQuote, PaymentLink, PaymentRequest, PayoutFieldDescriptor };

export interface LinkWithRequest {
  link: PaymentLink;
  request: PaymentRequest;
  /** Paying in any asset (issue 8.30). Optional so older API responses still parse. */
  pay?: { pathPayments: boolean; maxSlippageBps: number };
}

/** A link row from `GET /links`; paid rows carry refund totals when refunds are on. */
export interface PaymentLinkWithRefunds extends PaymentLink {
  refundSummary?: LinkRefundSummary | null;
}

/** One way to pay a link's outstanding amount with another asset (issue 4.64). */
export interface PayOption {
  sourceAsset: AssetRef;
  /** What the path costs right now, in `sourceAsset`. */
  sourceAmount: string;
  /** The most the buyer agrees to spend: `sourceAmount` plus the allowed slippage. */
  sendMax: string;
  /** Assets traded through between source and destination, in order. */
  path: AssetRef[];
  /** Epoch milliseconds. The quote stands until `expiresAt`. */
  quotedAt: number;
  expiresAt: number;
}

/** `GET /links/:id/pay-options`: what an account can pay a link with (issue 4.64). */
export interface PayOptions {
  linkAsset: AssetRef;
  /** The link's outstanding amount, which every option delivers. */
  amount: string;
  options: PayOption[];
}

/** One SEP-6 withdrawal type and the payout fields it needs (issue 5.24). */
export interface WithdrawTypeOption {
  /** The anchor's type name, e.g. "bank_account", "cash". */
  name: string;
  descriptors: PayoutFieldDescriptor[];
}

/** Anchor withdrawal types (each with its field descriptors) + the seller's
 *  previously-saved (masked) payout fields for the cash-out form (issues #32,
 *  5.24). */
export interface OfframpRequirements {
  /** Every withdrawal type the anchor offers — drives the rail picker and,
   *  per selected type, the dynamic form. */
  types: WithdrawTypeOption[];
  /** The type to preselect: the operator default when offered, or the only
   *  type when there is exactly one, else null and the seller must choose. */
  defaultType: string | null;
  /**
   * Previously-saved values, masked to last 4 chars server-side. Null on first
   * cash-out. The form uses these to show "already on file" and skips fields
   * the seller leaves blank (meaning "reuse saved value").
   */
  savedFields: Record<string, string> | null;
}

/** A webhook delivery record for timeline display. */
export interface WebhookDelivery {
  webhookId: string;
  linkId: string;
  event: string;
  statusCode: number | null;
  ok: boolean;
  error: string | null;
  createdAt: number;
}

export interface OfframpPollStatus {
  reason: string;
  message: string;
  at: number;
}

export interface LinkDetail {
  link: PaymentLink;
  request: PaymentRequest;
  deliveries: WebhookDelivery[];
  offrampPoll?: OfframpPollStatus | null;
  /** Raw upstream status from offramp_jobs.external_status (e.g. SEP-24 "incomplete"). Null when no job ran yet. */
  offrampExternalStatus: string | null;
  /** Refunds of this link's payments, oldest first (issue 5.45). Absent while refunds are off. */
  refunds?: Refund[];
  /** Totals over `refunds` (issue 5.45). Absent while refunds are off. */
  refundSummary?: LinkRefundSummary | null;
  /** Individual payments recorded against the link, when the API exposes them. */
  payments?: RefundPayment[];
}

/** One recorded payment, the unit a refund is made against (issues 4.58/4.59). */
export interface RefundPayment {
  linkId: string;
  txHash: string;
  /** Horizon's per-operation id. Null only for legacy rows that predate the column. */
  operationId: string | null;
  payer: string;
  amount: string;
  asset: AssetRef;
  ledger: number | null;
  createdAt: number;
}

/** `GET /links/:id/refunds/preflight` — can the buyer receive this refund? */
export interface RefundPreflight {
  ok: true;
  /** The resolved recipient: the buyer's M-address when they paid from one, else their G-address. */
  destination: string;
  /** SEP-29 `config.memo_required`: the seller must supply the buyer's deposit memo. */
  memoRequired: boolean;
}

/** `POST /links/:id/refunds` — the unsigned transaction for the seller's wallet. */
export interface PreparedRefund {
  refundId: string;
  /** Base64 transaction envelope. The server never signs it. */
  xdr: string;
  networkPassphrase: string;
  /** ISO time after which the transaction can no longer be submitted. */
  expiresAt: string;
}

export interface PrepareRefundInput {
  /** `<txHash>:<operationId>` of the payment being refunded. */
  payment: string;
  amount: string;
  memo?: string;
  memoType?: "text" | "id" | "hash";
}

/** `GET /links/:id/refunds` — every refund of the link and its totals. */
export interface RefundList {
  refunds: Refund[];
  summary: LinkRefundSummary;
}

export interface PaidWithItem {
  asset: { code: string; issuer?: string | null };
  amount: string;
}

/** Fields exposed on the public receipt — never includes seller PII. */
export interface PublicReceipt {
  reference: string;
  title: string;
  amount: string;
  asset: { code: string; issuer: string | null };
  status: string;
  txHash: string | null;
  payer: string | null;
  paidAmount: string | null;
  /** What the buyer paid with for path payments (issue 5.50 / 4.66). Null for plain payments. */
  paidWith?: PaidWithItem[] | null;
  createdAt: number;
  updatedAt: number;
}

export interface InvoiceLineItem {
  description: string;
  quantity: number;
  unitPrice: string;
}

export type InvoiceStatus = "draft" | "open" | "paid" | "overdue" | "void";

/** Whitelist view returned by GET /invoices/:id/public — never includes client email or address. */
export interface PublicInvoice {
  id: string;
  number: string;
  sellerName?: string;
  sellerDisplayName?: string;
  seller?: string;
  clientName: string;
  lineItems: InvoiceLineItem[];
  total: string;
  asset?: string | { code: string; issuer?: string | null };
  assetCode?: string;
  issuedAt: number | null;
  dueAt: number;
  status: InvoiceStatus;
  linkId: string | null;
  notes?: string | null;
  reference?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface Invoice {
  id: string;
  sellerId?: string;
  number: string | null;
  clientName: string;
  clientEmail?: string | null;
  clientAddress?: string | null;
  lineItems: InvoiceLineItem[];
  total: string;
  asset?: string | { code: string; issuer?: string | null };
  assetCode?: string;
  issuedAt: number | null;
  dueAt: number;
  status: InvoiceStatus;
  linkId: string | null;
  notes?: string | null;
  reference?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface AnchorAuthView {
  /** False when the deployment has no real anchor (mock / none). */
  required: boolean;
  connected: boolean;
  anchor: string | null;
  expiresAt: number | null;
}

export interface KycView {
  status: KycStatus;
  requiredFields: KycFieldSpec[];
  providedFields: Record<string, string>;
  message: string | null;
  lastSyncedAt: number | null;
}

/** The seller's stored identity profile, keyed by SEP-9 field name. PII: never log or persist it. */
export interface ProfileView {
  fields: Record<string, string>;
  updatedAt: Record<string, number>;
}

/** Wire shape of GET/PUT /seller/profile (issue 4.23). */
interface ProfileResponse {
  fields: Array<{ field: string; value: string; source: string; updatedAt: number }>;
}

export function toProfileView(res: ProfileResponse): ProfileView {
  const view: ProfileView = { fields: {}, updatedAt: {} };
  for (const f of res.fields ?? []) {
    view.fields[f.field] = f.value;
    view.updatedAt[f.field] = f.updatedAt;
  }
  return view;
}

/** Disclosure metadata only. Field values must never appear in this response. */
/** What the seller lets the anchor's SEP-24 form open pre-filled with (issue 3.17). Names only. */
export interface PrefillConsentView {
  anchorDomain: string;
  /** Allowlisted SEP-9 names the seller has a value for. */
  available: string[];
  /** The names they agreed to share. */
  fields: string[];
  grantedAt: number | null;
}

export interface KycDisclosure {
  anchorDomain: string;
  status: KycStatus;
  fields: Array<{
    name: string;
    sentAt: number;
    anchorStatus: string;
    error?: string | null;
  }>;
  consent: { grantedAt: number; revokedAt: number | null } | null;
}

// Browser calls go to NEXT_PUBLIC_API_URL; server-side calls fall back to API_URL.
//
// This has actually broken production once already (docs/FIXLOG.md, BUG-1.4,
// 2026-07-14): a Vercel build ran with NEXT_PUBLIC_API_URL unset, so this
// fallback got baked into the client bundle, and every visitor's browser
// silently tried (and failed) to reach `localhost:8787` on their own
// machine - no error naming the real cause, just "Create link" doing
// nothing. The fix that shipped afterward was procedural (a deploy-checklist
// reminder), not code - nothing here actually stopped it from recurring.
// This does: the fallback only applies outside production, and a production
// build (NODE_ENV=production) missing the variable fails loudly, in the
// browser, at load time - before any component gets a chance to issue a
// doomed request. See docs/MAINNET.md's "NEXT_PUBLIC_*" footgun section.
const DEV_FALLBACK = "http://localhost:8787";

const BROWSER_BASE = ((): string => {
  if (process.env.NEXT_PUBLIC_API_URL) return process.env.NEXT_PUBLIC_API_URL;
  if (process.env.NODE_ENV !== "production") return DEV_FALLBACK;

  // `typeof window` is a reliable environment check here (not a runtime
  // toggle): Next.js produces genuinely separate server and browser
  // bundles, and each evaluates this module's top level for the first time
  // in its own environment - a browser bundle really does run this inside
  // an actual browser. The server bundle doesn't need NEXT_PUBLIC_API_URL at
  // all if API_URL is set (see apiBase() below), so it isn't punished for a
  // client-only variable it never uses.
  if (typeof window !== "undefined") {
    throw new Error(
      "NEXT_PUBLIC_API_URL is not set. This is a production build, so there is no " +
        "localhost fallback - without it, every request from this browser would " +
        "silently target the visitor's own machine (this exact failure has happened " +
        "before - see docs/FIXLOG.md, BUG-1.4). Set NEXT_PUBLIC_API_URL and REBUILD: " +
        "NEXT_PUBLIC_* values are baked in at build time, so redeploying alone will " +
        "not pick up a newly-set value.",
    );
  }

  return DEV_FALLBACK;
})();

export function apiBase(): string {
  if (typeof window === "undefined") {
    return process.env.API_URL ?? BROWSER_BASE;
  }
  return BROWSER_BASE;
}

// Session token lives ONLY in memory for the lifetime of the page — never
// localStorage/sessionStorage (a persistent, JS-readable store is exactly what
// an XSS payload would go looking for). It's lost on a hard refresh; the
// httpOnly `session` cookie the API also sets is what survives that (sent
// automatically via `credentials: "include"`, never readable by this code).
let sessionToken: string | null = null;

export function setSessionToken(token: string | null): void {
  sessionToken = token;
}

export function getSessionToken(): string | null {
  return sessionToken;
}

// ── Typed error envelope ────────────────────────────────────────────────────

/** Machine-readable error codes the API can return in its `error` field. */
export type ApiErrorCode =
  | "not_found"
  | "invalid_body"
  | "conflict"
  | "kyc_required" // seller's SEP-12 KYC isn't ACCEPTED yet — see `missingFields`
  | "anchor_auth_required" // seller hasn't signed in to the anchor with their wallet (or it expired)
  | "destination_cannot_receive" // seller wallet can't receive the asset — see `details.trustlineUri`
  | "payment_rejected" // wallet transaction was refused by Horizon; see `details.reason`
  | "wallet_rejected" // buyer closed or rejected the wallet prompt
  | "insufficient_balance"
  | "missing_trustline"
  | "price_moved"
  | "no_path"
  | "wrong_network"
  | "unreachable" // synthetic — fetch itself threw (DNS / network down)
  | "server_error" // 5xx or unexpected non-JSON response
  | "consent_required" // per-anchor consent missing for KYC fields
  | "offramp_rejected" // anchor refused the amount/type; see `details.limits` and `details.availableTypes`
  // Operator telemetry (issue 5.21):
  | "unauthorized" // 401: the session or API key was rejected, sign in again (also: telemetry token rejected)
  | "rate_limited" // 429: too many requests, slow down
  | "telemetry_not_enabled" // deployment has no TELEMETRY_TOKEN configured
  | "telemetry_error" // any other telemetry-route failure
  | "anchor_unavailable" // 503: the seller's anchor is down or its circuit breaker is open
  | "offramp_disabled" // 501: this deployment has no off-ramp configured
  | "quote_expired" // 409 `quote_expired: <detail>`: the anchor quote lapsed before use
  | "quote_mismatch" // 409 `quote_mismatch`: the quote id does not match the link or amount
  | "request_in_progress" // 409: same Idempotency-Key still running, or key reused with a different body
  | "challenge_rejected" // anchor SEP-10 challenge refused (400/502)
  // Seller-signed refunds (issues 4.59, 4.60, 4.63):
  | "refunds_disabled" // 501: this deployment has not enabled refunds
  | "refund_destination_cannot_receive" // 422: the buyer's account cannot receive the refund; see `reason`
  | "refund_exceeds_refundable" // 409: more than the payment has left; see `refundable`
  | "refund_expired" // 409: the 300 s prepared transaction expired before it was signed
  | "refund_not_prepared" // 409: the refund is no longer waiting to be signed
  | "invalid_refund_amount" // 400: zero, negative, or more than 7 decimals
  | "invalid_memo" // 400: a memo the network cannot encode
  | "malformed_xdr" // 400: the wallet returned something the SDK cannot parse
  | "invalid_operations" // 400: not exactly one payment operation
  | "source_mismatch" // 400: an operation source differs from the transaction source
  | "transaction_mismatch" // 400: the signed transaction is not the one that was prepared
  | "fee_bump_not_supported"; // 400: a fee-bump envelope was returned

const BY_REASON_409: Record<string, ApiErrorCode> = {
  insufficient_balance: "insufficient_balance",
  missing_trustline: "missing_trustline",
  price_moved: "price_moved",
  no_path: "no_path",
  wrong_network: "wrong_network",
};

// Codes the API names explicitly; these win over the generic `>= 500` rule.
const EXPLICIT: Record<string, ApiErrorCode> = {
  anchor_unavailable: "anchor_unavailable",
  offramp_disabled: "offramp_disabled",
  refunds_disabled: "refunds_disabled",
  // 409s the refund sheet has to tell apart, so they win over the generic one.
  refund_expired: "refund_expired",
  refund_not_prepared: "refund_not_prepared",
  refund_exceeds_refundable: "refund_exceeds_refundable",
  request_in_progress: "request_in_progress",
  idempotency_key_reuse: "request_in_progress",
  challenge_rejected: "challenge_rejected",
};

const BY_CODE: Record<string, ApiErrorCode> = {
  not_found: "not_found",
  invalid_body: "invalid_body",
  kyc_required: "kyc_required",
  offramp_rejected: "offramp_rejected",
  anchor_auth_required: "anchor_auth_required",
  destination_cannot_receive: "destination_cannot_receive",
  payment_rejected: "payment_rejected",
  // The KYC panel branches on this to open the consent dialog (issue 5.32).
  consent_required: "consent_required",
  unauthorized: "unauthorized",
  rate_limited: "rate_limited",
  refund_destination_cannot_receive: "refund_destination_cannot_receive",
  invalid_refund_amount: "invalid_refund_amount",
  invalid_memo: "invalid_memo",
  malformed_xdr: "malformed_xdr",
  invalid_operations: "invalid_operations",
  source_mismatch: "source_mismatch",
  transaction_mismatch: "transaction_mismatch",
  fee_bump_not_supported: "fee_bump_not_supported",
};

/**
 * Map an API error response to an ApiErrorCode. Pure. Precedence: explicit new
 * codes, then `>= 500`, then 409 + `reason`, 409 + `payment_rejected`, 409 as
 * `conflict`, then by `error` code, else `server_error`.
 */
export function classifyError(status: number, body: Record<string, unknown>): ApiErrorCode {
  const error = typeof body.error === "string" ? body.error : "";
  const reason = typeof body.reason === "string" ? body.reason : "";

  if (Object.hasOwn(EXPLICIT, error)) return EXPLICIT[error]!;
  if (error.startsWith("quote_expired")) return "quote_expired";
  if (error.startsWith("quote_mismatch")) return "quote_mismatch";

  if (status >= 500) return "server_error";

  if (status === 409 && Object.hasOwn(BY_REASON_409, reason)) return BY_REASON_409[reason]!;
  if (status === 409 && error === "payment_rejected") return "payment_rejected";
  if (status === 409) return "conflict";

  return Object.hasOwn(BY_CODE, error) ? BY_CODE[error]! : "server_error";
}

/** Structured error thrown by http() so callers can branch on code. */
export interface ErasureResult {
  erased: string[];
  anchors: Array<{ anchorDomain: string; result: string }>;
  retained: Array<{ what: string; why: string }>;
}

export class CheckoutError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    readonly status: number,
    detail: string,
    /** Set when `code === "kyc_required"` and the API named specific missing fields. */
    readonly missingFields?: string[],
    /** Everything else in the error body — e.g. `reason`, `trustlineUri`. */
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${code} (${status}): ${detail}`);
    this.name = "CheckoutError";
  }
}

function describeOffRampRejected(err: CheckoutError): string {
  const limits = (err.details.limits ?? {}) as { minAmount?: number; maxAmount?: number };
  const { minAmount, maxAmount } = limits;
  if (minAmount !== undefined && maxAmount !== undefined) {
    return `The anchor only accepts cash-outs between ${minAmount} and ${maxAmount}. Adjust the amount and try again.`;
  }
  if (minAmount !== undefined) return `The anchor requires a cash-out of at least ${minAmount}.`;
  if (maxAmount !== undefined) return `The anchor accepts cash-outs of at most ${maxAmount}.`;
  return "The anchor can't process this cash-out as requested.";
}

/** Map an error code to copy suitable for a seller-facing dashboard. */
export function describeError(err: CheckoutError): string {
  switch (err.code) {
    case "not_found":
      return "This link no longer exists. It may have been removed or the id is wrong.";
    case "invalid_body":
      return "The data sent to the server was invalid. Check your inputs and try again.";
    case "conflict":
      return "This action cannot be completed right now. The link may be in an unexpected state. Try refreshing.";
    case "kyc_required":
      return "Identity verification is required before you can cash out. See the panel above.";
    case "offramp_rejected":
      return describeOffRampRejected(err);
    case "anchor_auth_required":
      return "Sign in to the anchor with your wallet first. See the identity verification panel.";
    case "destination_cannot_receive":
      return "Your wallet can't receive this asset yet. Add the trustline and try again.";
    case "payment_rejected":
      return "The network rejected this payment. Check your balance, trustline, and wallet network, then try again.";
    case "insufficient_balance":
      return "Your wallet does not have enough balance to pay this invoice.";
    case "missing_trustline":
      return "Your wallet needs a trustline for this asset before it can pay.";
    case "price_moved":
      return "The price changed while you were signing. Get a new price and try again.";
    case "no_path":
      return "There is not enough market depth to pay this in the selected asset right now. Pay in the link asset instead.";
    case "wrong_network":
      return "Your wallet is connected to the wrong Stellar network for this invoice.";
    case "wallet_rejected":
      return "The wallet request was cancelled.";
    case "unreachable":
      return "We can't reach the payment service right now. Check your connection and try again.";
    case "server_error":
      return "Something went wrong on the server. Please try again in a moment.";
    case "anchor_unavailable":
      return "The anchor is currently unavailable. Please try again later.";
    case "offramp_disabled":
      return "Offramping is currently disabled for this anchor.";
    case "quote_expired":
      return "The quote expired before the transaction could complete. Get a new quote.";
    case "quote_mismatch":
      return "This quote no longer matches the link. Get a new quote.";
    case "request_in_progress":
      return "This request is already being processed. Please wait.";
    case "challenge_rejected":
      return "The anchor rejected the sign-in challenge. Please try again.";
    case "consent_required":
      return "You need to approve sharing these identity fields with the anchor before submitting.";
    case "unauthorized":
      return "Your session has expired or is not valid. Sign in again to continue.";
    case "rate_limited":
      return "Too many requests. Wait a moment and try again.";
    case "refunds_disabled":
      return "Refunds are not enabled on this deployment.";
    case "refund_destination_cannot_receive": {
      const message = typeof err.details.message === "string" ? err.details.message : null;
      return message ?? "The buyer's account cannot receive this refund yet.";
    }
    case "refund_exceeds_refundable": {
      const refundable = typeof err.details.refundable === "string" ? err.details.refundable : null;
      return refundable
        ? `Only ${refundable} is still refundable for this payment.`
        : "That is more than this payment still has refundable.";
    }
    case "refund_expired":
      return "That prepared refund expired before it was signed. Start again to prepare a new one.";
    case "refund_not_prepared":
      return "This refund is no longer waiting to be signed. Check its status before trying again.";
    case "invalid_refund_amount":
      return "Enter a valid refund amount greater than zero, with at most 7 decimals.";
    case "invalid_memo":
      return "That memo cannot be encoded on Stellar. Check it with the buyer and try again.";
    case "malformed_xdr":
      return "The wallet returned a transaction that could not be read. Nothing was sent.";
    case "invalid_operations":
      return "The signed transaction did not contain exactly one payment. Nothing was sent.";
    case "source_mismatch":
      return "The signed transaction did not come from the seller's wallet. Nothing was sent.";
    case "transaction_mismatch":
      return "The signed transaction did not match the prepared refund. Start again and sign the exact transaction.";
    case "fee_bump_not_supported":
      return "The wallet returned a fee-bump transaction, which refunds do not support. Nothing was sent.";
    default:
      return "An unexpected error occurred. Please try again.";
  }
}

// ── HTTP client ─────────────────────────────────────────────────────────────

/**
 * Thin fetch wrapper.
 *
 * - 2xx → parse JSON and return `T` (204 → `undefined`, e.g. DELETE /webhooks/:id)
 * - 4xx/5xx → extract `{ error: string }` envelope and throw `CheckoutError`
 * - Network failure → throw `CheckoutError` with code `"unreachable"`
 */
/**
 * Offset between this browser's clock and the API's, in ms, learned from the
 * `Date` header of every response.
 *
 * A checkout countdown driven by `Date.now()` is wrong by however far the
 * buyer's clock is off — and phones are routinely minutes out. Since `expiresAt`
 * is a server timestamp, comparing it to a skewed local clock can show time
 * remaining on a link the server already considers expired, or the reverse.
 */
let serverSkewMs = 0;

/** `Date.now()` corrected onto the server's clock. */
export function serverNow(): number {
  return Date.now() + serverSkewMs;
}

/** Exposed for tests; the header path is the real one. */
export function setServerSkewForTest(ms: number): void {
  serverSkewMs = ms;
}

async function http<T>(path: string, init?: RequestInit & { idempotencyKey?: string; raw?: boolean }): Promise<T> {
  const isFormData = typeof FormData !== "undefined" && init?.body instanceof FormData;
  const headers: Record<string, string> = {
    ...(isFormData ? {} : { "content-type": "application/json" }),
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  if (sessionToken) headers.authorization = `Bearer ${sessionToken}`;
  if (init?.idempotencyKey) headers["idempotency-key"] = init.idempotencyKey;

  let res: Response;
  try {
    res = await fetch(`${apiBase()}${path}`, {
      ...init,
      headers,
      cache: "no-store",
      credentials: "include", // send the httpOnly session cookie cross-origin
    });
  } catch {
    throw new CheckoutError("unreachable", 0, "Network request failed");
  }

  // Learn the clock offset from any response, including error ones — the
  // header is just as good there, and a failing poll is exactly when a stale
  // countdown would mislead.
  const dateHeader = res.headers.get("date");
  if (dateHeader) {
    const serverMs = Date.parse(dateHeader);
    if (!Number.isNaN(serverMs)) serverSkewMs = serverMs - Date.now();
  }

  if (!res.ok) {
    // The session is no longer good for anything — drop it so the UI can
    // re-authenticate rather than retrying with a dead token.
    if (res.status === 401) setSessionToken(null);
    const raw = await res.text().catch(() => "");
    const body = parseJsonObject(raw) ?? {};
    const { error, missingFields: rawMissing, message, ...details } = body;
    const apiCode = typeof error === "string" ? error : undefined;
    const missingFields = Array.isArray(rawMissing) ? (rawMissing as string[]) : undefined;
    const code: ApiErrorCode = classifyError(res.status, body);
    const detail = typeof message === "string" ? message : (apiCode ?? res.statusText);
    // The refund preflight answers in plain words and describeError shows them,
    // so for that one code `message` is kept with the details.
    if (code === "refund_destination_cannot_receive" && typeof message === "string") details.message = message;
    throw new CheckoutError(code, res.status, detail, missingFields, details);
  }

  if (res.status === 204) return undefined as T;
  if (init?.raw) return res.blob() as unknown as Promise<T>;
  return res.json() as Promise<T>;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** One anchor-advertised indicative price (issue 3.5). Never a firm quote. */
export interface IndicativePrice {
  targetCurrency: string;
  price: string;
  deliveryMethods: string[];
}

export interface OfframpPreview {
  indicative: true;
  prices: IndicativePrice[];
  sourceAmount: string;
}

export interface CreateLinkInput {
  title: string;
  amount: string;
  assetCode: "USDC" | "XLM";
  expiresInMinutes?: number;
}

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  linkId: string;
  event: string;
  statusCode: number | null;
  ok: boolean;
  error: string | null;
  createdAt: number;
}

export interface Webhook {
  id: string;
  url: string;
  secretLast4: string;
  previousSecretLast4: string | null;
  previousSecretExpiresAt: number | null;
  deletedAt: number | null;
  createdAt: number;
}

export interface AuthChallenge {
  transaction: string;
  network_passphrase: string;
}

export interface ApiKeyInfo {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  lastUsedAt: number | null;
  createdAt: number;
  revokedAt: number | null;
}

export interface ApiKeyCreated {
  id: string;
  name: string;
  key: string;
  scopes: string[];
  env: "live" | "test";
}

export type UsdcTrustlineStatus =
  | { ok: true }
  | { ok: false; reason: string; message: string; trustlineUri?: string };

export interface HealthResponse {
  ok: boolean;
  network: string;
  sellerWallet: string;
  usdcTrustline: UsdcTrustlineStatus;
}

export const api = {
  createLink: (input: CreateLinkInput, idempotencyKey?: string) =>
    http<LinkWithRequest>("/links", { method: "POST", body: JSON.stringify(input), idempotencyKey }),

  listLinks: () => http<{ links: PaymentLinkWithRefunds[] }>("/links"),

  getLink: (id: string) => http<LinkWithRequest>(`/links/${id}`),

  /** Which assets this account can pay the link with, and how much of each (issue 4.64). */
  getPayOptions: (id: string, account: string) =>
    http<PayOptions>(`/links/${id}/pay-options?account=${encodeURIComponent(account)}`),

  submitPayment: (id: string, signedXdr: string) =>
    http<{ txHash: string }>(`/links/${id}/submit`, {
      method: "POST",
      body: JSON.stringify({ signedXdr }),
    }),

  /** Anchor field descriptors + masked saved payout fields for the cash-out form (issue #32). */
  getOfframpRequirements: (id: string) => http<OfframpRequirements>(`/links/${id}/offramp-requirements`),

  getDetail: (id: string) => http<LinkDetail>(`/links/${id}/detail`),

  /** Individual payments recorded against a link. A refund names one of these. */
  listRefundPayments: (id: string) => http<{ payments: RefundPayment[] }>(`/links/${id}/payments`),

  /** Can the buyer's account receive `amount` of this link's asset? */
  refundPreflight: (id: string, payment: string, amount: string) =>
    http<RefundPreflight>(
      `/links/${id}/refunds/preflight?payment=${encodeURIComponent(payment)}&amount=${encodeURIComponent(amount)}`,
    ),

  /** Build the unsigned refund transaction for the seller's wallet to sign. */
  prepareRefund: (id: string, input: PrepareRefundInput, idempotencyKey?: string) =>
    http<PreparedRefund>(`/links/${id}/refunds`, {
      method: "POST",
      body: JSON.stringify(input),
      idempotencyKey,
    }),

  /** Relay the seller-signed refund. Confirmation still comes from the ledger.
   *  `outcome: "unknown"` (202) means Horizon gave no definite answer. */
  submitRefund: (id: string, refundId: string, signedXdr: string) =>
    http<{ txHash: string; outcome: "submitted" | "replayed" | "unknown" }>(`/links/${id}/refunds/${refundId}/submit`, {
      method: "POST",
      body: JSON.stringify({ signedXdr }),
    }),

  /** Every refund of the link, with the confirmed and pending totals. */
  listRefunds: (id: string) => http<RefundList>(`/links/${id}/refunds`),

  getReceipt: (reference: string) => http<PublicReceipt>(`/r/${reference}`),

  getPublicInvoice: (id: string) => http<PublicInvoice>(`/invoices/${id}/public`),

  listInvoices: (status?: InvoiceStatus | "all" | string) =>
    http<{ invoices: Invoice[] }>(
      `/invoices${status && status !== "all" ? `?status=${encodeURIComponent(status)}` : ""}`,
    ),

  /** Indicative SEP-38 prices for a paid link — no firm quote is consumed. */
  getOfframpPreview: (id: string, currency?: string) =>
    http<OfframpPreview>(
      `/links/${id}/offramp-preview${currency ? `?currency=${encodeURIComponent(currency)}` : ""}`,
    ),

  health: () => http<HealthResponse>("/health"),

  /** The route returns the whole OffRampQuote — including `expiresAt` (epoch
   *  ms, the ANCHOR's own TTL) — so the type is the shared one rather than a
   *  redeclaration that drops fields (issue 5.22 dropped exactly that one). */
  quoteCashOut: (id: string, targetCurrency: string, withdrawType?: string) =>
    http<OffRampQuote>(
      `/links/${id}/cash-out/quote?targetCurrency=${targetCurrency}${
        withdrawType ? `&withdrawType=${encodeURIComponent(withdrawType)}` : ""
      }`,
    ),

  cashOut: (
    id: string,
    targetCurrency: string,
    payoutFields: Record<string, string> = {},
    idempotencyKey?: string,
    quoteId?: string,
    withdrawType?: string,
  ) =>
    http<{
      job: {
        jobId: string;
        status: string;
        targetAmount: string;
        targetCurrency: string;
        /** When the anchor's firm quote expires — epoch ms on the SERVER's
         *  clock; compare against serverNow(), never Date.now() (issue 5.22). */
        quoteExpiresAt: number;
        quoteExpiresInSeconds: number;
        /** Whether the anchor quoted this or we computed it (issue 3.22). The
         *  dashboard must say so: an indicative figure means the anchor sets
         *  the final amount, not that we promise one. */
        quoteKind?: "firm" | "indicative";
      };
      interactiveUrl?: string;
      /** The anchor's deposit instructions — the seller's wallet signs and sends this. */
      transfer?: WithdrawTransfer;
    }>(
      `/links/${id}/cash-out`,
      {
        method: "POST",
        body: JSON.stringify({
          targetCurrency,
          payoutFields,
          ...(quoteId ? { quoteId } : {}),
          ...(withdrawType ? { withdrawType } : {}),
        }),
        idempotencyKey,
      },
    ),


  getCashOutTransfer: (id: string) =>
    http<{ transfer: WithdrawTransfer }>(`/links/${id}/cash-out/transfer`),

  /** Tell the API the hash of the transfer the seller just sent to the anchor.
   *  A claim the reconciliation report later verifies on Horizon (issue 4.32). */
  recordTransferSent: (id: string, hash: string) =>
    http<{ ok: boolean; jobId: string; hash: string }>(`/links/${id}/cash-out/transfer-sent`, {
      method: "POST",
      body: JSON.stringify({ hash }),
    }),

  exportCsv: (from?: string, to?: string): Promise<Blob> => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const qs = params.toString();
    return http<Blob>(`/links/export/csv${qs ? `?${qs}` : ""}`, {
      raw: true,
      headers: { accept: "text/csv" },
    });
  },
  // Wallet-native login (SEP-10): getAuthChallenge() -> sign with the wallet ->
  // submitAuthChallenge() -> setSessionToken(token) on success.
  getAuthChallenge: (account: string) => http<AuthChallenge>(`/auth?account=${encodeURIComponent(account)}`),

  submitAuthChallenge: (transaction: string) =>
    http<{ token: string; expiresAt: number }>("/auth", { method: "POST", body: JSON.stringify({ transaction }) }).then((res) => {
      setSessionToken(res.token);
      return res;
    }),

  logout: () => http<{ ok: true }>("/auth/logout", { method: "POST" }).finally(() => setSessionToken(null)),
  getKyc: (opts?: { refresh?: boolean }) =>
    http<KycView>(`/seller/kyc${opts?.refresh ? "?refresh=1" : ""}`),
  getProfile: () => http<ProfileResponse>("/seller/profile").then(toProfileView),
  /** Sends only the given fields; the API rejects empty values with 422 `invalid_fields`. */
  saveProfile: (fields: Record<string, string>) =>
    http<ProfileResponse>("/seller/profile", { method: "PUT", body: JSON.stringify(fields) }).then(toProfileView),
  /** Right to erasure (NDPA). Session auth only; `confirm` must be the seller's wallet address. */
  eraseProfile: (confirm: string) =>
    http<ErasureResult>("/seller/profile", { method: "DELETE", body: JSON.stringify({ confirm }) }),
  /**
   * Data-subject export (NDPA right of access): every personal-data section the
   * API holds for the seller, as a JSON file. Session auth only; rate-limited to
   * a few downloads an hour, so callers should expect a 429 `rate_limited`.
   */
  exportMyData: (): Promise<Blob> =>
    http<Blob>("/seller/profile/export", { raw: true, headers: { accept: "application/json" } }),
  getPrefillConsent: () => http<PrefillConsentView>("/seller/kyc/prefill-consent"),
  /** Replaces the shared set; `[]` withdraws it. */
  setPrefillConsent: (fields: string[]) =>
    http<PrefillConsentView>("/seller/kyc/prefill-consent", { method: "PUT", body: JSON.stringify({ fields }) }),
  getDisclosures: () => http<KycDisclosure[]>("/seller/kyc/disclosures"),
  deleteAnchorKyc: (anchorDomain: string) => http<{ anchorDomain: string; anchorResult: "deleted" | "not_found"; localDataErased: true }>(
    `/seller/kyc/disclosures/${encodeURIComponent(anchorDomain)}`, { method: "DELETE" },
  ),

  // The seller's own SEP-10 session with the anchor: getAnchorChallenge() ->
  // sign with the wallet -> completeAnchorAuth(). Quay never signs it.
  getAnchorAuth: () => http<AnchorAuthView>("/seller/anchor-auth"),

  getAnchorChallenge: () =>
    http<{ transaction: string; networkPassphrase: string }>("/seller/anchor-auth/challenge", { method: "POST" }),

  completeAnchorAuth: (transaction: string) =>
    http<{ connected: true; anchor: string; expiresAt: number }>("/seller/anchor-auth", {
      method: "POST",
      body: JSON.stringify({ transaction }),
    }),

  disconnectAnchorAuth: () =>
    http<void>("/seller/anchor-auth", { method: "DELETE" }),

  submitKyc: (fields: Record<string, string>) =>
    http<KycView>("/seller/kyc", { method: "PUT", body: JSON.stringify(fields) }),

  // KYC consent
  listKycConsents: () =>
    http<{ consents: Array<{
      id: string;
      anchorDomain: string;
      fields: string[];
      grantedAt: number;
      revokedAt: number | null;
      grantedVia: string;
      noticeVersion: string;
    }> }>("/seller/kyc/consent"),

  grantKycConsent: (anchorDomain: string, fields: string[]) =>
    http<{
      id: string;
      anchorDomain: string;
      fields: string[];
      grantedAt: number;
      revokedAt: number | null;
      grantedVia: string;
      noticeVersion: string;
    }>("/seller/kyc/consent", { method: "POST", body: JSON.stringify({ anchorDomain, fields }) }),

  revokeKycConsent: (anchorDomain: string) =>
    http<{ revoked: boolean; anchorDomain: string; note: string }>(`/seller/kyc/consent/${encodeURIComponent(anchorDomain)}`, { method: "DELETE" }),
  submitKycFiles: (formData: FormData) =>
    http<KycView>("/seller/kyc/files", { method: "PUT", body: formData }),

  listWebhooks: () => http<{ webhooks: Webhook[] }>("/webhooks"),

  createWebhook: (url: string) =>
    http<Webhook & { secret: string }>("/webhooks", { method: "POST", body: JSON.stringify({ url }) }),

  deleteWebhook: (id: string) => http<void>(`/webhooks/${id}`, { method: "DELETE" }),

  rotateWebhookSecret: (id: string) =>
    http<Webhook & { secret: string }>(`/webhooks/${id}/rotate-secret`, { method: "POST" }),

  listWebhookDeliveries: (id: string, opts: { limit?: number; cursor?: string | null } = {}) => {
    const params = new URLSearchParams();
    if (opts.limit) params.set("limit", String(opts.limit));
    if (opts.cursor) params.set("cursor", opts.cursor);
    const qs = params.toString();
    return http<{ deliveries: WebhookDelivery[]; nextCursor: string | null }>(
      `/webhooks/${id}/deliveries${qs ? `?${qs}` : ""}`,
    );
  },

  // ── API Keys (issue #40) ───────────────────────────────────────────────

  listApiKeys: () =>
    http<{
      keys: ApiKeyInfo[];
      availableScopes: string[];
      defaultScopes: string[];
    }>("/api-keys"),

  createApiKey: (input: { name: string; env?: "live" | "test"; scopes?: string }) =>
    http<ApiKeyCreated>("/api-keys", { method: "POST", body: JSON.stringify(input) }),

  revokeApiKey: (id: string) =>
    http<{ id: string; revokedAt: number }>(`/api-keys/${id}`, { method: "DELETE" }),
};

// ── Operator telemetry (issue 5.21) ─────────────────────────────────────────
// Token-per-call: the operator's TELEMETRY_TOKEN is typed into the ops page,
// held ONLY in that page's memory, and attached here — never persisted, never
// mixed with the seller session above.

export interface TelemetrySummaryRow {
  anchorDomain: string;
  corridor: string;
  count: number;
  settledCount: number;
  failedCount: number;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  meanSpread: number | null;
}

export interface TelemetryRow {
  anchorDomain: string;
  corridor: string;
  sellAsset: string;
  sellAmount: string;
  quotedRate: string;
  effectiveRate: string | null;
  feeAmount: string | null;
  quotedAt: number;
  initiatedAt: number | null;
  settledAt: number | null;
  status: string;
  failureReason: string | null;
}

async function telemetryFetch<T>(path: string, token: string): Promise<T> {
  const res = await fetch(`${apiBase()}${path}`, {
    headers: { authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (res.status === 401) throw new CheckoutError('unauthorized', 401, 'That token was rejected.');
  if (res.status === 404)
    throw new CheckoutError(
      'telemetry_not_enabled',
      404,
      'Telemetry is not enabled on this deployment (TELEMETRY_TOKEN unset).',
    );
  if (!res.ok) throw new CheckoutError('telemetry_error', res.status, `Telemetry request failed (${res.status}).`);
  return (await res.json()) as T;
}

export function getTelemetrySummary(token: string): Promise<{ summary: TelemetrySummaryRow[] }> {
  return telemetryFetch('/telemetry/summary', token);
}

export function getTelemetryRows(
  token: string,
  opts: { corridor?: string; limit?: number } = {},
): Promise<{ rows: TelemetryRow[] }> {
  const params = new URLSearchParams();
  if (opts.corridor) params.set('corridor', opts.corridor);
  if (opts.limit) params.set('limit', String(opts.limit));
  const qs = params.toString();
  return telemetryFetch(`/telemetry/rows${qs ? `?${qs}` : ''}`, token);
}
