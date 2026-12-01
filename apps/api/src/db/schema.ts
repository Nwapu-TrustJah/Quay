import { sqliteTable, text, integer, index, uniqueIndex, primaryKey } from "drizzle-orm/sqlite-core";

export const sellers = sqliteTable("sellers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  wallet: text("wallet").notNull().unique(),
  profileKind: text("profile_kind", { enum: ["individual", "organization"] })
    .notNull()
    .default("individual"),
  /**
   * JSON-serialised Record<string,string> of the seller's last-used payout
   * fields (e.g. bank account number). Never emitted in logs or webhooks;
   * exposed to the dashboard only in masked form. Null until the seller
   * completes their first cash-out. Deprecated in favor of payoutFieldsEncrypted.
   */
  payoutFieldsJson: text("payout_fields_json"),
  lastActiveAt: integer("last_active_at"),
  /**
   * AES-256-GCM encrypted blob (iv || authTag || ciphertext) of the seller's
   * last-used payout fields at rest (issue 4.34).
   */
  payoutFieldsEncrypted: text("payout_fields_encrypted"),
  createdAt: integer("created_at").notNull(),
});

export const links = sqliteTable("links", {
  id: text("id").primaryKey(),
  reference: text("reference").notNull().unique(),
  sellerId: text("seller_id").notNull(),
  destination: text("destination").notNull(),
  muxedId: text("muxed_id"), // SEP-23 correlation id; null in memo mode (the default)
  title: text("title").notNull(),
  amount: text("amount").notNull(),
  assetCode: text("asset_code").notNull(),
  assetIssuer: text("asset_issuer"), // null = native XLM
  status: text("status").notNull(),
  txHash: text("tx_hash"),
  payer: text("payer"),
  paidAmount: text("paid_amount"),
  /** Surplus once cumulative payments exceed the requested amount (issue 1.4). */
  overpaidAmount: text("overpaid_amount"),
  offrampJobId: text("offramp_job_id"),
  offrampTargetCurrency: text("offramp_target_currency"),
  offrampStatus: text("offramp_status"),
  /** Indicative rate captured at preview time (issue 3.5 telemetry). */
  offrampIndicativeRate: text("offramp_indicative_rate"),
  /** Firm rate from the SEP-38 POST /quote (issue 3.5 telemetry). */
  offrampRate: text("offramp_rate"),
  /** Absolute delta: firm − indicative (issue 3.5 telemetry). */
  offrampRateDelta: text("offramp_rate_delta"),
  /** Anchor fee quoted at cash-out time (issue 1.5), so the receipt can reproduce it. */
  offrampFeeAmount: text("offramp_fee_amount"),
  offrampFeeCurrency: text("offramp_fee_currency"),
  offrampFeeSource: text("offramp_fee_source"), // "anchor" | "estimated"
  offrampNetTargetAmount: text("offramp_net_target_amount"),
  expiresAt: integer("expires_at"),
  /** Set to 1 for rows created by the demo seed script. Shown as a badge in the
   *  dashboard and cleaned up by `pnpm demo:reset` / POST /demo/reset. */
  isDemo: integer("is_demo", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

// Authoritative ledger of every payment recorded against a link — cumulative
// accounting (issue 1.4) sums these rather than trusting a single payment.
// Unique on (tx_hash, operation_id) — see `migrateLegacyLinkPaymentsTable` in
// db/client.ts — not tx_hash alone: a transaction can carry more than one
// payment operation to the same link (issue 4.11), and each is its own row.
export const linkPayments = sqliteTable("link_payments", {
  id: text("id").primaryKey(),
  linkId: text("link_id").notNull(),
  txHash: text("tx_hash").notNull(),
  /** Horizon's per-operation pagingToken. NULL only on rows written before
   *  this column existed — see `migrateLegacyLinkPaymentsTable`. */
  operationId: text("operation_id"),
  payer: text("payer").notNull(),
  /** The payer's M-address when the payment came from one (issue 2.14). */
  payerMuxed: text("payer_muxed"),
  amount: text("amount").notNull(),
  assetCode: text("asset_code").notNull(),
  assetIssuer: text("asset_issuer"), // null = native XLM
  /** Ledger the payment settled in. Nullable: rows written before the column
   *  existed have no value. */
  ledger: integer("ledger"),
  /** What the payer actually spent when this was a path payment (issue 4.66).
   *  All three are NULL for a plain payment and for rows written before they
   *  existed — those read back as plain payments. */
  sourceAssetCode: text("source_asset_code"),
  sourceAssetIssuer: text("source_asset_issuer"), // null = native XLM
  sourceAmount: text("source_amount"),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  index("link_payments_link_id_idx").on(table.linkId),
  uniqueIndex("link_payments_tx_hash_operation_id_unique").on(table.txHash, table.operationId),
]);

/**
 * Refunds a seller sends back against one payment (issue 4.58). One column per
 * field of the `Refund` type in @checkout/core (issue 1.13). A refund names
 * the `link_payments` row it returns by (payment_tx_hash, payment_operation_id);
 * SQLite has no composite FK here, so the repository's callers enforce it.
 */
export const refunds = sqliteTable("refunds", {
  id: text("id").primaryKey(),
  linkId: text("link_id").notNull(),
  sellerId: text("seller_id").notNull(),
  paymentTxHash: text("payment_tx_hash").notNull(),
  paymentOperationId: text("payment_operation_id").notNull(),
  /** The buyer's G-address the refund goes to. */
  destination: text("destination").notNull(),
  /** M-address id when the buyer paid from a muxed account. */
  destinationMuxedId: text("destination_muxed_id"),
  memo: text("memo"),
  /** text | id | hash, when `memo` is set. */
  memoType: text("memo_type"),
  amount: text("amount").notNull(),
  assetCode: text("asset_code").notNull(),
  assetIssuer: text("asset_issuer"), // null = native XLM
  /** prepared | submitted | confirmed | failed (REFUND_STATUSES). */
  status: text("status").notNull(),
  /** Hash of the unsigned transaction handed to the seller to sign (issue
   *  4.59). Signing does not change a transaction's hash, so 4.60 requires the
   *  signed XDR to hash to this. */
  unsignedTxHash: text("unsigned_tx_hash"),
  /** The refund transaction's hash; null until submitted. Unique when set. */
  txHash: text("tx_hash"),
  failureReason: text("failure_reason"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  index("refunds_link_id_idx").on(table.linkId),
  index("refunds_payment_idx").on(table.paymentTxHash, table.paymentOperationId),
  index("refunds_status_idx").on(table.status),
  // SQLite treats NULLs as distinct, so only refunds with a hash collide.
  uniqueIndex("refunds_tx_hash_unique").on(table.txHash),
]);

export const webhooks = sqliteTable("webhooks", {
  id: text("id").primaryKey(),
  sellerId: text("seller_id").notNull(),
  url: text("url").notNull(),
  secretEncrypted: text("secret_encrypted").notNull(),
  secretLast4: text("secret_last4").notNull(),
  previousSecretEncrypted: text("previous_secret_encrypted"),
  previousSecretLast4: text("previous_secret_last4"),
  previousSecretExpiresAt: integer("previous_secret_expires_at"),
  deletedAt: integer("deleted_at"),
  createdAt: integer("created_at").notNull(),
});

export const webhookDeliveries = sqliteTable("webhook_deliveries", {
  id: text("id").primaryKey(),
  webhookId: text("webhook_id").notNull(),
  linkId: text("link_id"),
  event: text("event").notNull(),
  /** Which attempt number this row records (1-based). */
  attempt: integer("attempt").notNull().default(1),
  /** ID of the queue entry this delivery belongs to. Null for legacy rows. */
  queueEntryId: text("queue_entry_id"),
  statusCode: integer("status_code"),
  ok: integer("ok", { mode: "boolean" }).notNull(),
  error: text("error"),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  index("webhook_deliveries_webhook_id_created_at_idx").on(table.webhookId, table.createdAt),
]);

/**
 * Durable delivery queue.  Each row = one pending (or dead-lettered) delivery.
 * The worker claims rows by atomically flipping status from "pending" → "claimed",
 * then delivers, then either resolves → "delivered" or reschedules / dead-letters.
 *
 * status lifecycle:
 *   pending → claimed → delivered
 *                    ↘ pending  (transient failure, next_attempt_at bumped)
 *                    ↘ dead     (exhausted max attempts)
 *   dead   → pending  (manual replay via POST /webhooks/deliveries/:id/replay)
 */
export const webhookQueue = sqliteTable("webhook_queue", {
  id: text("id").primaryKey(),
  webhookId: text("webhook_id").notNull(),
  linkId: text("link_id"),
  event: text("event").notNull(),
  /** JSON-serialised event payload — the exact body that will be signed & sent. */
  payload: text("payload").notNull(),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: integer("next_attempt_at").notNull(),
  /** pending | claimed | delivered | dead */
  status: text("status").notNull().default("pending"),
  lastStatusCode: integer("last_status_code"),
  lastError: text("last_error"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  index("idx_webhook_queue_due").on(table.status, table.nextAttemptAt),
]);

export const offrampQuotes = sqliteTable("offramp_quotes", {
  quoteId: text("quote_id").primaryKey(),
  linkId: text("link_id").notNull(),
  sellAssetCode: text("sell_asset_code").notNull(),
  sellAssetIssuer: text("sell_asset_issuer"), // null = native XLM
  sellAmount: text("sell_amount").notNull(),
  buyCurrency: text("buy_currency").notNull(),
  price: text("price").notNull(),
  // SEP-6 withdraw type resolved at quote time. `initiate()` must reuse it —
  // quoting for one rail and withdrawing on another is how a seller ends up
  // paid at a rate that was never quoted for their actual payout method.
  // NULL on rows saved before this column existed.
  withdrawType: text("withdraw_type"),
  // The figures shown to the seller at quote time; null on pre-existing rows.
  quotedRate: text("quoted_rate"),
  quotedTargetAmount: text("quoted_target_amount"),
  quotedFeeAmount: text("quoted_fee_amount"),
  quotedFeeSource: text("quoted_fee_source"),
  quotedNetTargetAmount: text("quoted_net_target_amount"),
  // "firm" | "indicative"; null on rows saved before indicative quotes existed
  // (all of which were firm).
  quotedKind: text("quoted_kind"),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const offrampJobs = sqliteTable("offramp_jobs", {
  jobId: text("job_id").primaryKey(),
  linkId: text("link_id").notNull(),
  anchor: text("anchor").notNull(),
  // Whose anchor session polls this job. Null on rows from before
  // withdrawals ran per seller (one shared platform account).
  sellerId: text("seller_id"),
  account: text("account"),
  targetCurrency: text("target_currency").notNull(),
  targetAmount: text("target_amount").notNull(),
  rate: text("rate").notNull(),
  status: text("status").notNull(),
  externalStatus: text("external_status"),
  lastError: text("last_error"),
  // What was sold, so deposit instructions that arrive after the withdraw call
  // can name the asset. NULL on rows from before these columns existed.
  sellAssetCode: text("sell_asset_code"),
  sellAssetIssuer: text("sell_asset_issuer"),
  sellAmount: text("sell_amount"),
  // JSON WithdrawTransfer the anchor published later (SEP-6
  // pending_user_transfer_start). Payment instructions, not a secret, but the
  // memo is not logged.
  transferJson: text("transfer_json"),
  lastPollError: text("last_poll_error"),
  lastPollErrorAt: integer("last_poll_error_at"),
  lastPollReason: text("last_poll_reason"),
  // When the offramp.transfer_required webhook was first sent for this job.
  // Null means the transfer instructions haven't been surfaced yet; once set,
  // the webhook is not re-fired on subsequent polls or restarts.
  transferNotifiedAt: integer("transfer_notified_at"),
  // Reconciliation (4.32). `sellerTxHash` is the seller's CLAIM of the on-chain
  // transfer to the anchor: never proof, the report checks it on Horizon.
  // The anchor_* columns are what the anchor's SEP-6 transaction reported,
  // verbatim decimal strings. All NULL until known.
  sellerTxHash: text("seller_tx_hash"),
  amountIn: text("amount_in"),
  amountFee: text("amount_fee"),
  stellarTransactionId: text("stellar_transaction_id"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

// Keyed by seller (never by link) — identity is submitted once and reused
// across every link. `fieldsEncrypted` is the only PII column: an AES-256-GCM
// blob of the seller's submitted field values, opaque without KYC_ENCRYPTION_KEY.
export const sellerKyc = sqliteTable("seller_kyc", {
  sellerId: text("seller_id").notNull(),
  // The anchor home domain this state belongs to; "legacy" for unattributable old rows.
  anchorDomain: text("anchor_domain").notNull(),
  // The SEP-12 customer `type` this state was read under; "" when no type is
  // configured. One customer can hold a different status per type, so the type
  // is part of the key and a status for one type is never read as another.
  kycType: text("kyc_type").notNull().default(""),
  // The Stellar account `customer_id` belongs to at the anchor. Null on rows
  // written when every seller shared the platform's account.
  account: text("account"),
  customerId: text("customer_id"),
  status: text("status").notNull(),
  requiredFields: text("required_fields").notNull(), // JSON KycFieldSpec[] — not PII, just schema metadata
  fieldsEncrypted: text("fields_encrypted").notNull(), // AES-256-GCM blob of Record<string,string>
  // Per-field status from the anchor's `provided_fields` (SEP-12). JSON array of ProvidedFieldStatus.
  providedFieldStatus: text("provided_field_status"),
  // Field names (not values) sent to the anchor in the last submission. JSON string[].
  sentFields: text("sent_fields"),
  callbackTokenHash: text("callback_token_hash"),
  message: text("message"),
  lastSyncedAt: integer("last_synced_at"),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.sellerId, table.anchorDomain, table.kycType] }),
  index("seller_kyc_callback_token_hash_idx").on(table.callbackTokenHash),
]);

/** Last successful send of each field to an anchor. Contains names and times only. */
export const kycDisclosureFields = sqliteTable("kyc_disclosure_fields", {
  sellerId: text("seller_id").notNull(),
  anchorDomain: text("anchor_domain").notNull(),
  fieldName: text("field_name").notNull(),
  sentAt: integer("sent_at").notNull(),
}, (table) => [
  uniqueIndex("kyc_disclosure_field_unique").on(table.sellerId, table.anchorDomain, table.fieldName),
]);

// A seller's SEP-10 session with an anchor, issued to the seller's own wallet.
// `tokenEncrypted` is a bearer credential for that seller at the anchor — it
// can read their KYC and start a withdrawal, never move funds.
export const anchorSessions = sqliteTable("anchor_sessions", {
  sellerId: text("seller_id").notNull(),
  anchorDomain: text("anchor_domain").notNull(),
  account: text("account").notNull(),
  tokenEncrypted: text("token_encrypted").notNull(),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.sellerId, table.anchorDomain] }),
]);

export const watcherCursors = sqliteTable("watcher_cursors", {
  account: text("account").primaryKey(),
  cursor: text("cursor").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

// Dedup ledger for the watcher (issue 4.11). Keyed on (tx_hash, operation_id)
// — not tx_hash alone: a Stellar transaction can carry up to 100 operations,
// and a payment is one operation, not the whole transaction. `operation_id` is
// Horizon's pagingToken; it's NULL only on rows migrated from before this column
// existed, and `isProcessed` treats a NULL row as "the whole transaction was
// processed" to preserve the dedup behavior anything already settled had.
export const processedTx = sqliteTable("processed_tx", {
  txHash: text("tx_hash").notNull(),
  operationId: text("operation_id"),
  linkId: text("link_id"),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.txHash, table.operationId] }),
  index("processed_tx_tx_hash_idx").on(table.txHash),
]);

export const idempotencyKeys = sqliteTable("idempotency_keys", {
  key: text("key").notNull(),
  sellerId: text("seller_id").notNull(),
  endpoint: text("endpoint").notNull(),
  requestHash: text("request_hash").notNull(),
  responseStatus: integer("response_status").notNull(),
  responseBody: text("response_body").notNull(),
  createdAt: integer("created_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.key, table.sellerId] }),
]);

// Logout / compromise revocation for session JWTs, keyed by the token's own
// `jti`. `expiresAt` mirrors the token's own `exp` — once a token would fail
// verification on expiry alone, its revocation row is dead weight and gets
// swept.
export const revokedTokens = sqliteTable("revoked_tokens", {
  jti: text("jti").primaryKey(),
  expiresAt: integer("expires_at").notNull(),
  revokedAt: integer("revoked_at").notNull(),
});

/**
 * Passive off-ramp telemetry (issue #20, 3.8). One row per cash-out, upserted
 * by id as it progresses through quoted -> initiated -> settled / failed.
 * No product surface consumes this yet — it exists purely to accumulate the
 * dataset (anchor settlement latency, effective spread) cheaply now, since it
 * can't be backfilled later.
 */
export const offrampTelemetry = sqliteTable("offramp_telemetry", {
  id: text("id").primaryKey(),
  anchorDomain: text("anchor_domain").notNull(),
  corridor: text("corridor").notNull(),
  sellAsset: text("sell_asset").notNull(),
  sellAmount: text("sell_amount").notNull(),
  /** In-memory mock/testanchor rate at quote time, if available. */
  indicativeRate: text("indicative_rate"),
  /** The firm rate returned by quote(). */
  quotedRate: text("quoted_rate").notNull(),
  quotedAt: integer("quoted_at").notNull(),
  initiatedAt: integer("initiated_at"),
  settledAt: integer("settled_at"),
  /** Derived from the anchor-reported amount_out at settlement, not the quote. */
  effectiveRate: text("effective_rate"),
  feeAmount: text("fee_amount"),
  status: text("status").notNull(),
  failureReason: text("failure_reason"),
});

/**
 * Scoped API keys for programmatic access (issue #40, 6.3).
 *
 * Security invariants:
 *   - `hash` is an scrypt digest of the full key — the plaintext is NEVER stored.
 *   - `prefix` is a lookup prefix of the key (safe to index and display).
 *   - `scopes` is a comma-separated list drawn from ApiKeyScope.
 *   - `revokedAt` non-null means the key is invalid regardless of hash match.
 *   - `lastUsedAt` is updated asynchronously (fire-and-forget) to avoid adding
 *     latency to the hot path.
 */
export const apiKeys = sqliteTable("api_keys", {
  id: text("id").primaryKey(),
  sellerId: text("seller_id").notNull(),
  name: text("name").notNull(),
  /** Lookup prefix of the plaintext key — used for display / lookup. */
  prefix: text("prefix").notNull(),
  /** scrypt hash of the full plaintext key (hex-encoded). */
  hash: text("hash").notNull(),
  /** Comma-separated scope list, e.g. "links:read,links:write". */
  scopes: text("scopes").notNull(),
  lastUsedAt: integer("last_used_at"),
  createdAt: integer("created_at").notNull(),
  /** Non-null when the key has been revoked. */
  revokedAt: integer("revoked_at"),
});

/**
 * Per-anchor consent record for KYC field disclosure.
 * No PII values in this table — only field names (from SEP-9 catalogue) and metadata.
 */
export const kycConsents = sqliteTable("kyc_consents", {
  id: text("id").primaryKey(),
  sellerId: text("seller_id").notNull(),
  anchorDomain: text("anchor_domain").notNull(),
  fields: text("fields").notNull(), // JSON string[] of SEP-9 field names
  grantedAt: integer("granted_at").notNull(),
  revokedAt: integer("revoked_at"),
  grantedVia: text("granted_via").notNull(), // 'session'
  noticeVersion: text("notice_version").notNull(),
}, (table) => [
  uniqueIndex("kyc_consents_seller_anchor_unique").on(table.sellerId, table.anchorDomain),
]);

/**
 * Anchors this deployment can cash out through (issue 3.21). No secrets: an
 * anchor is a public domain plus how to talk to it; authority comes from each
 * seller's own SEP-10 session (`anchor_sessions`).
 */
export const anchors = sqliteTable("anchors", {
  id: text("id").primaryKey(),
  homeDomain: text("home_domain").notNull(),
  // Origin the guessed endpoint layout hangs off when SEP-1 discovery fails (was ANCHOR_URL).
  baseUrl: text("base_url").notNull(),
  displayName: text("display_name").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  protocol: text("protocol", { enum: ["auto", "sep6", "sep24"] }).notNull().default("auto"),
  withdrawType: text("withdraw_type"),
  // JSON string[] of target currencies; [] means "any".
  corridors: text("corridors").notNull().default("[]"),
  rateSource: text("rate_source"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  uniqueIndex("anchors_home_domain_unique").on(table.homeDomain),
]);

/**
 * Which SEP-9 fields a seller agreed to share with an anchor to pre-fill its
 * SEP-24 form (issue 3.17). Field names only, never values.
 */
export const prefillConsents = sqliteTable("prefill_consents", {
  sellerId: text("seller_id").notNull(),
  anchorDomain: text("anchor_domain").notNull(),
  fields: text("fields").notNull(), // JSON string[] of SEP-9 field names
  grantedAt: integer("granted_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.sellerId, table.anchorDomain] }),
]);

/**
 * A seller's reusable identity values, one row per (seller, field) (issue 4.23).
 * Field names are canonical SEP-9 names and are not PII; `valueEncrypted` is an
 * AES-256-GCM blob of exactly one value and never plaintext.
 */
export const sellerProfile = sqliteTable("seller_profile", {
  sellerId: text("seller_id").notNull(),
  field: text("field").notNull(),
  valueEncrypted: text("value_encrypted").notNull(),
  source: text("source").notNull(), // 'seller' | 'migrated_from_seller_kyc'
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.sellerId, table.field] }),
]);

/**
 * Append-only record of who read a seller's identity data (issue 8.15). One row
 * per access, written where plaintext leaves the repository toward a caller.
 * `fields` is a JSON array of field NAMES; a value never goes in this table.
 * Rows are only ever inserted, then deleted by the 2-year retention sweep.
 */
export const piiAudit = sqliteTable("pii_audit", {
  id: text("id").primaryKey(),
  at: integer("at").notNull(),
  sellerId: text("seller_id").notNull(),
  actorType: text("actor_type", { enum: ["session", "api_key", "system"] }).notNull(),
  /** Seller id for a session, the API key id for a key, a fixed label (e.g. "cash-out-gate") for the system. */
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  fields: text("fields"), // JSON string[] of field names, never values
  requestId: text("request_id"),
}, (table) => [
  index("pii_audit_seller_at_idx").on(table.sellerId, table.at),
  index("pii_audit_at_idx").on(table.at),
]);

/**
 * Per-seller counter for sequential invoice numbers (issue 4.68).
 * Incremented atomically via INSERT ... ON CONFLICT DO UPDATE ... RETURNING.
 */
export const invoiceCounters = sqliteTable("invoice_counters", {
  sellerId: text("seller_id").primaryKey(),
  lastNumber: integer("last_number").notNull(),
});

