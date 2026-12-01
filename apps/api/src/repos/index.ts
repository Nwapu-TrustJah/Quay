import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { ApiKeyScope } from "../services/api-keys";
import { decodeScopesFromDb, encodeScopesForDb } from "../services/api-keys";
import type {
  AnchorSession,
  AnchorSessionRepository,
  CreateLinkInput,
  KycFieldSpec,
  KycRecord,
  KycRepository,
  KycConsent,
  KycConsentRepository,
  KycStatus,
  LinkPaymentRecord,
  LinkRepository,
  Refund,
  RefundMemoType,
  RefundPatch,
  RefundRepository,
  RefundStatus,
  OffRampStateRepository,
  PaymentLink,
  PrefillConsent,
  PrefillConsentRepository,
  ProfileField,
  ProfileFieldSource,
  ProvidedFieldStatus,
  Seller,
  SellerProfileKind,
  SellerProfileRepository,
  SellerRepository,
  TokenRevocationRepository,
  StoredOffRampJob,
  StoredOffRampQuote,
  Webhook,
  WebhookDelivery,
  WebhookQueueEntry,
  WebhookRepository,
  WatcherStateRepository,
  OffRampTelemetryRepository,
  OffRampTelemetryRow,
  OffRampTelemetryStatus,
  OffRampTelemetrySummary,
  AssetRef,
  WithdrawTransfer,
} from "@checkout/core";
import { assertRefundTransition, InvalidCursorError } from "@checkout/core";
import type { DB } from "../db/client";
import {
  links,
  linkPayments,
  sellers,
  webhooks,
  webhookDeliveries,
  webhookQueue,
  watcherCursors,
  processedTx,
  offrampQuotes,
  offrampJobs,
  sellerKyc,
  anchorSessions,
  revokedTokens,
  offrampTelemetry,
  apiKeys,
  kycConsents,
  anchors,
  prefillConsents,
  sellerProfile,
  refunds,
  invoiceCounters,
} from "../db/schema";
import { ProfileFieldRejectedError, fromStroops, sep9Field, toStroops } from "@checkout/core";
import { newId } from "../services/ids";
import type { AnchorRecord, AnchorRepository } from "../services/anchor-registry";
import { computeKeyId, decryptPii, encryptPii, getBlobKeyId, type PiiKeyring } from "../crypto/pii";
import { decryptSecret, encryptSecret, last4 } from "../services/secret-crypto";
import type { Logger } from "pino";

type LinkRow = typeof links.$inferSelect;

const OPEN_STATUSES = ["active", "underpaid"];

// A payment that settled is worth attesting regardless of what the seller did
// with the proceeds afterwards, so the off-ramp states stay in scope — the
// attestation is about the buyer's payment, not the cash-out.

function assetFromRow(row: LinkRow): AssetRef {
  return { code: row.assetCode, issuer: row.assetIssuer ?? null };
}

function rowToLink(row: LinkRow): PaymentLink {
  return {
    id: row.id,
    reference: row.reference,
    sellerId: row.sellerId,
    destination: row.destination,
    muxedId: row.muxedId ?? null,
    title: row.title,
    amount: row.amount,
    asset: assetFromRow(row),
    status: row.status as PaymentLink["status"],
    txHash: row.txHash ?? null,
    payer: row.payer ?? null,
    paidAmount: row.paidAmount ?? null,
    overpaidAmount: row.overpaidAmount ?? null,
    offrampJobId: row.offrampJobId ?? null,
    offrampTargetCurrency: row.offrampTargetCurrency ?? null,
    offrampStatus: (row.offrampStatus ?? null) as PaymentLink["offrampStatus"],
    offrampIndicativeRate: row.offrampIndicativeRate ?? null,
    offrampRate: row.offrampRate ?? null,
    offrampRateDelta: row.offrampRateDelta ?? null,
    offrampFeeAmount: row.offrampFeeAmount ?? null,
    offrampFeeCurrency: row.offrampFeeCurrency ?? null,
    offrampFeeSource: row.offrampFeeSource ?? null,
    offrampNetTargetAmount: row.offrampNetTargetAmount ?? null,
    expiresAt: row.expiresAt ?? null,
    isDemo: row.isDemo ?? false,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class DrizzleLinkRepository implements LinkRepository {
  constructor(private readonly db: DB) {}

  async create(input: CreateLinkInput): Promise<PaymentLink> {
    const now = Date.now();
    const row: LinkRow = {
      id: input.id,
      reference: input.reference,
      sellerId: input.sellerId,
      destination: input.destination,
      muxedId: input.muxedId,
      title: input.title,
      amount: input.amount,
      assetCode: input.asset.code,
      assetIssuer: input.asset.issuer,
      status: "active",
      txHash: null,
      payer: null,
      paidAmount: null,
      overpaidAmount: null,
      offrampJobId: null,
      offrampTargetCurrency: null,
      offrampStatus: null,
      offrampIndicativeRate: null,
      offrampRate: null,
      offrampRateDelta: null,
      offrampFeeAmount: null,
      offrampFeeCurrency: null,
      offrampFeeSource: null,
      offrampNetTargetAmount: null,
      expiresAt: input.expiresAt,
      isDemo: input.isDemo ?? false,
      createdAt: now,
      updatedAt: now,
    };
    await this.db.insert(links).values(row);
    return rowToLink(row);
  }

  async findById(id: string): Promise<PaymentLink | null> {
    const rows = await this.db.select().from(links).where(eq(links.id, id)).limit(1);
    return rows[0] ? rowToLink(rows[0]) : null;
  }

  async findByReference(reference: string): Promise<PaymentLink | null> {
    const rows = await this.db.select().from(links).where(eq(links.reference, reference)).limit(1);
    return rows[0] ? rowToLink(rows[0]) : null;
  }

  async listBySeller(sellerId: string): Promise<PaymentLink[]> {
    const rows = await this.db.select().from(links).where(eq(links.sellerId, sellerId));
    return rows.map(rowToLink).sort((a, b) => b.createdAt - a.createdAt);
  }

  async listByStatus(status: PaymentLink["status"]): Promise<PaymentLink[]> {
    const rows = await this.db.select().from(links).where(eq(links.status, status));
    return rows.map(rowToLink);
  }

  /**
   * Cash-outs in `offramp_pending` grouped by the anchor's raw status
   * (`offramp_jobs.external_status`, NULL until the first poll). One grouped
   * query rather than loading every job; the caller buckets unknown values.
   */
  async countPendingByExternalStatus(): Promise<Array<{ externalStatus: string | null; count: number }>> {
    const rows = await this.db
      .select({ externalStatus: offrampJobs.externalStatus, count: sql<number>`count(*)` })
      .from(links)
      .innerJoin(offrampJobs, eq(offrampJobs.jobId, links.offrampJobId))
      .where(eq(links.status, "offramp_pending"))
      .groupBy(offrampJobs.externalStatus);
    return rows.map((r) => ({ externalStatus: r.externalStatus ?? null, count: Number(r.count) }));
  }

  async activeDestinations(): Promise<string[]> {
    const rows = await this.db
      .select({ destination: links.destination })
      .from(links)
      .where(inArray(links.status, OPEN_STATUSES));
    return [...new Set(rows.map((r) => r.destination))];
  }

  async openLinksForDestination(destination: string): Promise<PaymentLink[]> {
    const rows = await this.db
      .select()
      .from(links)
      .where(and(eq(links.destination, destination), inArray(links.status, OPEN_STATUSES)));
    return rows.map(rowToLink);
  }

  async save(link: PaymentLink): Promise<void> {
    await this.db
      .update(links)
      .set({
        status: link.status,
        txHash: link.txHash,
        payer: link.payer,
        paidAmount: link.paidAmount,
        overpaidAmount: link.overpaidAmount,
        offrampJobId: link.offrampJobId,
        offrampTargetCurrency: link.offrampTargetCurrency,
        offrampStatus: link.offrampStatus,
        offrampIndicativeRate: link.offrampIndicativeRate,
        offrampRate: link.offrampRate,
        offrampRateDelta: link.offrampRateDelta,
        offrampFeeAmount: link.offrampFeeAmount,
        offrampFeeCurrency: link.offrampFeeCurrency,
        offrampFeeSource: link.offrampFeeSource,
        offrampNetTargetAmount: link.offrampNetTargetAmount,
        updatedAt: Date.now(),
      })
      .where(eq(links.id, link.id));
  }

  async claimForCashOut(id: string, allowedStatuses: Array<PaymentLink["status"]>): Promise<boolean> {
    const updated = await this.db
      .update(links)
      .set({
        status: "offramp_pending",
        updatedAt: Date.now(),
      })
      .where(and(eq(links.id, id), inArray(links.status, allowedStatuses)))
      .returning({ id: links.id });
    return updated.length > 0;
  }

  async releaseCashOutClaim(id: string, restoreStatus: PaymentLink["status"]): Promise<void> {
    await this.db
      .update(links)
      .set({
        status: restoreStatus,
        updatedAt: Date.now(),
      })
      .where(and(eq(links.id, id), eq(links.status, "offramp_pending")));
  }

  /**
   * Delete rows flagged as demo data. Called by `pnpm demo:reset` and by
   * `POST /demo/reset`.
   *
   * `sellerId` scopes the delete to one seller's demo rows. It is required on
   * the HTTP path: SEP-10 registration is open, so any keypair holder can
   * authenticate, and an unscoped delete let any one of them wipe every
   * seller's demo data on a shared testnet deployment. Omitting it (the CLI
   * path, which is already an operator-level action) keeps the original
   * delete-everything behaviour.
   */
  async deleteDemo(sellerId?: string): Promise<number> {
    const where = sellerId
      ? and(eq(links.isDemo, true), eq(links.sellerId, sellerId))
      : eq(links.isDemo, true);
    const rows = await this.db.select({ id: links.id }).from(links).where(where);
    if (rows.length > 0) {
      await this.db.delete(links).where(where);
    }
    return rows.length;
  }

  /**
   * The oldest demo-flagged link, or null when the demo has not been seeded.
   *
   * Oldest rather than newest so the /demo page keeps pointing at the same
   * link across re-seeds that only append — the seed script creates its
   * headline "Handcrafted Ceramic Mug" row first.
   */
  async findDemo(): Promise<PaymentLink | null> {
    const rows = await this.db
      .select()
      .from(links)
      .where(eq(links.isDemo, true))
      .orderBy(links.createdAt)
      .limit(1);
    return rows[0] ? rowToLink(rows[0]) : null;
  }

  async recordPayment(payment: LinkPaymentRecord): Promise<void> {
    await this.db
      .insert(linkPayments)
      .values({
        id: newId("pmt"),
        linkId: payment.linkId,
        txHash: payment.txHash,
        operationId: payment.operationId,
        payer: payment.payer,
        payerMuxed: payment.payerMuxed ?? null,
        amount: payment.amount,
        assetCode: payment.asset.code,
        assetIssuer: payment.asset.issuer,
        ledger: payment.ledger,
        sourceAssetCode: payment.sourceAsset?.code ?? null,
        sourceAssetIssuer: payment.sourceAsset?.issuer ?? null,
        sourceAmount: payment.sourceAmount ?? null,
        createdAt: payment.createdAt,
      })
      .onConflictDoNothing({ target: [linkPayments.txHash, linkPayments.operationId] });
  }

  async paymentLedger(txHash: string): Promise<number | null> {
    const rows = await this.db
      .select({ ledger: linkPayments.ledger })
      .from(linkPayments)
      .where(eq(linkPayments.txHash, txHash))
      .limit(1);
    return rows[0]?.ledger ?? null;
  }

  async sumPaymentsForLink(linkId: string): Promise<string> {
    const rows = await this.db
      .select({ amount: linkPayments.amount })
      .from(linkPayments)
      .where(eq(linkPayments.linkId, linkId));
    const total = rows.reduce((sum, r) => sum + toStroops(r.amount), 0n);
    return fromStroops(total);
  }

  /**
   * Every payment recorded against one link, oldest first (issues 4.58, 4.66).
   * Rows written before `operation_id`/`ledger` existed read back as "" and 0;
   * rows written before the source columns existed read back as plain payments.
   */
  async listPaymentsForLink(linkId: string): Promise<LinkPaymentRecord[]> {
    const rows = await this.db
      .select()
      .from(linkPayments)
      .where(eq(linkPayments.linkId, linkId))
      .orderBy(asc(linkPayments.createdAt), asc(linkPayments.txHash), asc(linkPayments.operationId));
    return rows.map((r) => ({
      linkId: r.linkId,
      txHash: r.txHash,
      // NULL only on rows written before the operation column existed.
      operationId: r.operationId ?? "",
      payer: r.payer,
      payerMuxed: r.payerMuxed ?? null,
      amount: r.amount,
      asset: { code: r.assetCode, issuer: r.assetIssuer ?? null },
      ledger: r.ledger ?? 0,
      createdAt: r.createdAt,
      sourceAsset: r.sourceAssetCode
        ? { code: r.sourceAssetCode, issuer: r.sourceAssetIssuer ?? null }
        : null,
      sourceAmount: r.sourceAmount ?? null,
    }));
  }

  /** Every payment recorded against any of the seller's links, newest first (privacy export). */
  async listPaymentsBySeller(sellerId: string, limit = 10_001): Promise<SellerPaymentRow[]> {
    const rows = await this.db
      .select({
        linkId: linkPayments.linkId,
        txHash: linkPayments.txHash,
        payer: linkPayments.payer,
        amount: linkPayments.amount,
        assetCode: linkPayments.assetCode,
        assetIssuer: linkPayments.assetIssuer,
        ledger: linkPayments.ledger,
        createdAt: linkPayments.createdAt,
      })
      .from(linkPayments)
      .innerJoin(links, eq(links.id, linkPayments.linkId))
      .where(eq(links.sellerId, sellerId))
      .orderBy(desc(linkPayments.createdAt))
      .limit(limit);
    return rows.map((r) => ({ ...r, ledger: r.ledger ?? null }));
  }

}

function rowToRefund(row: typeof refunds.$inferSelect): Refund {
  return {
    id: row.id,
    linkId: row.linkId,
    sellerId: row.sellerId,
    paymentTxHash: row.paymentTxHash,
    paymentOperationId: row.paymentOperationId,
    destination: row.destination,
    destinationMuxedId: row.destinationMuxedId ?? null,
    memo: row.memo ?? null,
    memoType: (row.memoType as RefundMemoType | null) ?? null,
    amount: row.amount,
    asset: { code: row.assetCode, issuer: row.assetIssuer ?? null },
    status: row.status as RefundStatus,
    unsignedTxHash: row.unsignedTxHash ?? null,
    txHash: row.txHash ?? null,
    failureReason: row.failureReason ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// A stored decimal amount as a whole number of stroops, in SQLite integer
// arithmetic. Amounts are canonical decimal strings with at most seven
// decimals, and the largest Stellar amount is below 2^63 stroops, so this
// is exact where a cast to REAL would not be.
const REFUND_AMOUNT_STROOPS = sql.raw(
  "(CAST(CASE WHEN instr(amount, '.') = 0 THEN amount ELSE substr(amount, 1, instr(amount, '.') - 1) END AS INTEGER) * 10000000" +
    " + CAST(substr((CASE WHEN instr(amount, '.') = 0 THEN '' ELSE substr(amount, instr(amount, '.') + 1) END) || '0000000', 1, 7) AS INTEGER))",
);

/** Refunds in libSQL (issue 4.58). Lists are newest first. */
export class DrizzleRefundRepository implements RefundRepository {
  constructor(private readonly db: DB) {}

  async create(refund: Refund): Promise<void> {
    await this.db.insert(refunds).values({
      id: refund.id,
      linkId: refund.linkId,
      sellerId: refund.sellerId,
      paymentTxHash: refund.paymentTxHash,
      paymentOperationId: refund.paymentOperationId,
      destination: refund.destination,
      destinationMuxedId: refund.destinationMuxedId,
      memo: refund.memo,
      memoType: refund.memoType,
      amount: refund.amount,
      assetCode: refund.asset.code,
      assetIssuer: refund.asset.issuer,
      status: refund.status,
      unsignedTxHash: refund.unsignedTxHash,
      txHash: refund.txHash,
      failureReason: refund.failureReason,
      createdAt: refund.createdAt,
      updatedAt: refund.updatedAt,
    });
  }

  /**
   * One INSERT ... SELECT ... WHERE, like claimForCashOut's single UPDATE:
   * SQLite runs a statement atomically, so the sum this reads cannot change
   * before the row is written. "No row inserted" means the payment does not
   * have that much left.
   */
  async claim(refund: Refund, paymentAmount: string): Promise<boolean> {
    const result = await this.db.run(sql`
      INSERT INTO refunds (
        id, link_id, seller_id, payment_tx_hash, payment_operation_id, destination,
        destination_muxed_id, memo, memo_type, amount, asset_code, asset_issuer,
        status, unsigned_tx_hash, tx_hash, failure_reason, created_at, updated_at
      )
      SELECT
        ${refund.id}, ${refund.linkId}, ${refund.sellerId}, ${refund.paymentTxHash},
        ${refund.paymentOperationId}, ${refund.destination}, ${refund.destinationMuxedId},
        ${refund.memo}, ${refund.memoType}, ${refund.amount}, ${refund.asset.code},
        ${refund.asset.issuer}, ${refund.status}, ${refund.unsignedTxHash}, ${refund.txHash},
        ${refund.failureReason},
        ${refund.createdAt}, ${refund.updatedAt}
      WHERE (
        SELECT COALESCE(SUM(${REFUND_AMOUNT_STROOPS}), 0)
        FROM refunds
        WHERE payment_tx_hash = ${refund.paymentTxHash}
          AND payment_operation_id = ${refund.paymentOperationId}
          AND status <> 'failed'
      ) + ${toStroops(refund.amount)} <= ${toStroops(paymentAmount)}
    `);
    return result.rowsAffected === 1;
  }

  async findById(id: string): Promise<Refund | null> {
    const rows = await this.db.select().from(refunds).where(eq(refunds.id, id)).limit(1);
    return rows[0] ? rowToRefund(rows[0]) : null;
  }

  async listByLink(linkId: string): Promise<Refund[]> {
    const rows = await this.db
      .select()
      .from(refunds)
      .where(eq(refunds.linkId, linkId))
      .orderBy(desc(refunds.createdAt), desc(refunds.id));
    return rows.map(rowToRefund);
  }

  async listByPayment(paymentTxHash: string, paymentOperationId: string): Promise<Refund[]> {
    const rows = await this.db
      .select()
      .from(refunds)
      .where(and(eq(refunds.paymentTxHash, paymentTxHash), eq(refunds.paymentOperationId, paymentOperationId)))
      .orderBy(desc(refunds.createdAt), desc(refunds.id));
    return rows.map(rowToRefund);
  }

  async listByStatus(status: RefundStatus): Promise<Refund[]> {
    const rows = await this.db
      .select()
      .from(refunds)
      .where(eq(refunds.status, status))
      .orderBy(desc(refunds.createdAt), desc(refunds.id));
    return rows.map(rowToRefund);
  }

  async update(id: string, patch: RefundPatch): Promise<Refund | null> {
    const set: Partial<typeof refunds.$inferInsert> = { updatedAt: Date.now() };
    if (patch.status !== undefined) set.status = patch.status;
    if (patch.txHash !== undefined) set.txHash = patch.txHash;
    if (patch.failureReason !== undefined) set.failureReason = patch.failureReason;
    await this.db.update(refunds).set(set).where(eq(refunds.id, id));
    return this.findById(id);
  }

  /** One UPDATE with the old status in the WHERE clause: the status check and
   *  the write are the same statement, so a writer working from a stale read
   *  changes nothing. */
  async transition(
    id: string,
    from: RefundStatus,
    to: RefundStatus,
    patch: Pick<RefundPatch, "txHash" | "failureReason"> = {},
  ): Promise<boolean> {
    assertRefundTransition(from, to);
    const set: Partial<typeof refunds.$inferInsert> = { status: to, updatedAt: Date.now() };
    if (patch.txHash !== undefined) set.txHash = patch.txHash;
    if (patch.failureReason !== undefined) set.failureReason = patch.failureReason;
    const result = await this.db
      .update(refunds)
      .set(set)
      .where(and(eq(refunds.id, id), eq(refunds.status, from)));
    return result.rowsAffected === 1;
  }
}

/** A payment as the seller's data export reports it. */
export interface SellerPaymentRow {
  linkId: string;
  txHash: string;
  payer: string;
  amount: string;
  assetCode: string;
  assetIssuer: string | null;
  ledger: number | null;
  createdAt: number;
}

function rowToSeller(
  row: typeof sellers.$inferSelect,
  piiKey?: Buffer | null,
  logger?: Logger | null,
): Seller {
  let payoutFields: Record<string, string> | null = null;
  if (row.payoutFieldsEncrypted) {
    if (piiKey) {
      try {
        payoutFields = JSON.parse(decryptPii(row.payoutFieldsEncrypted, piiKey)) as Record<string, string>;
      } catch {
        payoutFields = null;
        const payload = { event: "seller.payout_fields.decrypt_failed", sellerId: row.id };
        if (logger) {
          logger.warn(payload, "failed to decrypt seller payout fields");
        } else {
          console.warn(JSON.stringify(payload));
        }
      }
    } else {
      payoutFields = null;
    }
  } else if (row.payoutFieldsJson) {
    try {
      payoutFields = JSON.parse(row.payoutFieldsJson) as Record<string, string>;
    } catch {
      payoutFields = null;
    }
  }
  return {
    id: row.id,
    name: row.name,
    wallet: row.wallet,
    profileKind: row.profileKind,
    payoutFields,
    lastActiveAt: row.lastActiveAt ?? null,
    createdAt: row.createdAt,
  };
}

/**
 * Per-anchor KYC consent repository.
 * Records which fields a seller agreed to share with which anchor.
 * No PII values stored — only field names from SEP-9 catalogue and metadata.
 */
export class DrizzleKycConsentRepository implements KycConsentRepository {
  constructor(private readonly db: DB) {}

  private rowToConsent(row: typeof kycConsents.$inferSelect): KycConsent {
    return {
      id: row.id,
      sellerId: row.sellerId,
      anchorDomain: row.anchorDomain,
      fields: JSON.parse(row.fields) as string[],
      grantedAt: row.grantedAt,
      revokedAt: row.revokedAt ?? null,
      grantedVia: "session",
      noticeVersion: row.noticeVersion,
    };
  }

  async grant(consent: Omit<KycConsent, "id">): Promise<KycConsent> {
    const row = {
      id: newId("cnc"),
      sellerId: consent.sellerId,
      anchorDomain: consent.anchorDomain,
      fields: JSON.stringify(consent.fields),
      grantedAt: consent.grantedAt,
      revokedAt: consent.revokedAt ?? null,
      grantedVia: consent.grantedVia,
      noticeVersion: consent.noticeVersion,
    };
    await this.db
      .insert(kycConsents)
      .values(row)
      .onConflictDoUpdate({
        target: [kycConsents.sellerId, kycConsents.anchorDomain],
        set: row,
      });
    return this.rowToConsent(row);
  }

  async active(sellerId: string, anchorDomain: string): Promise<KycConsent | null> {
    const rows = await this.db
      .select()
      .from(kycConsents)
      .where(
        and(
          eq(kycConsents.sellerId, sellerId),
          eq(kycConsents.anchorDomain, anchorDomain),
          isNull(kycConsents.revokedAt),
        ),
      )
      .limit(1);
    return rows[0] ? this.rowToConsent(rows[0]) : null;
  }

  async revoke(sellerId: string, anchorDomain: string): Promise<void> {
    await this.db
      .update(kycConsents)
      .set({ revokedAt: Date.now() })
      .where(and(eq(kycConsents.sellerId, sellerId), eq(kycConsents.anchorDomain, anchorDomain)));
  }

  async list(sellerId: string): Promise<KycConsent[]> {
    const rows = await this.db
      .select()
      .from(kycConsents)
      .where(eq(kycConsents.sellerId, sellerId))
      .orderBy(desc(kycConsents.grantedAt));
    return rows.map(this.rowToConsent);
  }
}

/**
 * Per-seller, per-anchor consent to pre-fill the anchor's SEP-24 form (issue 3.17).
 * Names only; withdrawing consent deletes the row, so a stored row always has fields.
 */
export class DrizzlePrefillConsentRepository implements PrefillConsentRepository {
  constructor(private readonly db: DB) {}

  private rowToConsent(row: typeof prefillConsents.$inferSelect): PrefillConsent {
    let fields: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.fields);
      if (Array.isArray(parsed)) fields = parsed.filter((f): f is string => typeof f === "string");
    } catch {
      fields = [];
    }
    return { sellerId: row.sellerId, anchorDomain: row.anchorDomain, fields, grantedAt: row.grantedAt };
  }

  async get(sellerId: string, anchorDomain: string): Promise<PrefillConsent | null> {
    const rows = await this.db
      .select()
      .from(prefillConsents)
      .where(and(eq(prefillConsents.sellerId, sellerId), eq(prefillConsents.anchorDomain, anchorDomain)))
      .limit(1);
    return rows[0] ? this.rowToConsent(rows[0]) : null;
  }

  async set(
    sellerId: string,
    anchorDomain: string,
    fields: string[],
    now: number = Date.now(),
  ): Promise<PrefillConsent | null> {
    const unique = [...new Set(fields)].sort();
    if (unique.length === 0) {
      await this.db
        .delete(prefillConsents)
        .where(and(eq(prefillConsents.sellerId, sellerId), eq(prefillConsents.anchorDomain, anchorDomain)));
      return null;
    }
    const row = { sellerId, anchorDomain, fields: JSON.stringify(unique), grantedAt: now };
    await this.db
      .insert(prefillConsents)
      .values(row)
      .onConflictDoUpdate({ target: [prefillConsents.sellerId, prefillConsents.anchorDomain], set: row });
    return this.rowToConsent(row);
  }

  async list(sellerId: string): Promise<PrefillConsent[]> {
    const rows = await this.db
      .select()
      .from(prefillConsents)
      .where(eq(prefillConsents.sellerId, sellerId))
      .orderBy(asc(prefillConsents.anchorDomain));
    return rows.map((r) => this.rowToConsent(r));
  }
}

/** The `anchors` table (issue 3.21). */
export class DrizzleAnchorRepository implements AnchorRepository {
  constructor(private readonly db: DB) {}

  private rowToRecord(row: typeof anchors.$inferSelect): AnchorRecord {
    let corridors: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.corridors);
      if (Array.isArray(parsed)) corridors = parsed.filter((c): c is string => typeof c === "string");
    } catch {
      corridors = [];
    }
    return {
      id: row.id,
      homeDomain: row.homeDomain,
      baseUrl: row.baseUrl,
      displayName: row.displayName,
      enabled: row.enabled,
      protocol: row.protocol,
      withdrawType: row.withdrawType ?? null,
      corridors,
      rateSource: row.rateSource ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async list(): Promise<AnchorRecord[]> {
    const rows = await this.db.select().from(anchors).orderBy(asc(anchors.createdAt), asc(anchors.homeDomain));
    return rows.map((r) => this.rowToRecord(r));
  }

  async insert(record: AnchorRecord): Promise<void> {
    await this.db.insert(anchors).values({
      id: record.id,
      homeDomain: record.homeDomain,
      baseUrl: record.baseUrl,
      displayName: record.displayName,
      enabled: record.enabled,
      protocol: record.protocol,
      withdrawType: record.withdrawType,
      corridors: JSON.stringify(record.corridors),
      rateSource: record.rateSource,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
  }

  async setEnabled(homeDomain: string, enabled: boolean, now: number = Date.now()): Promise<boolean> {
    const updated = await this.db
      .update(anchors)
      .set({ enabled, updatedAt: now })
      .where(eq(anchors.homeDomain, homeDomain))
      .returning({ id: anchors.id });
    return updated.length > 0;
  }
}

export class DrizzleSellerRepository implements SellerRepository {
  constructor(
    private readonly db: DB,
    private readonly piiKey: Buffer | null = null,
    private readonly logger?: Logger | null,
  ) {}

  /**
   * Seed (once) and return the default seller for the given wallet.
   * If a seller with this wallet already exists, it is returned without modification.
   * Note that changing DEFAULT_SELLER_WALLET creates a second seller instead of renaming the first.
   */
  async ensureDefault(wallet: string, name: string): Promise<Seller> {
    const existing = await this.findByWallet(wallet);
    if (existing) {
      return existing;
    }
    const now = Date.now();
    const seller: typeof sellers.$inferSelect = {
      id: newId("sel"),
      name,
      wallet,
      profileKind: "individual",
      payoutFieldsJson: null,
      lastActiveAt: now,
      payoutFieldsEncrypted: null,
      createdAt: now,
    };
    await this.db.insert(sellers).values(seller).onConflictDoNothing({ target: sellers.wallet });
    const created = await this.findByWallet(wallet);
    if (!created) {
      throw new Error(`failed to create or find default seller for wallet ${wallet}`);
    }
    return created;
  }

  async findById(id: string): Promise<Seller | null> {
    const rows = await this.db.select().from(sellers).where(eq(sellers.id, id)).limit(1);
    return rows[0] ? rowToSeller(rows[0], this.piiKey, this.logger) : null;
  }

  async savePayoutFields(sellerId: string, fields: Record<string, string>): Promise<void> {
    if (!this.piiKey) {
      return;
    }
    const encrypted = encryptPii(JSON.stringify(fields), this.piiKey);
    await this.db
      .update(sellers)
      .set({ payoutFieldsEncrypted: encrypted, payoutFieldsJson: null })
      .where(eq(sellers.id, sellerId));
  }

  async saveProfileKind(sellerId: string, kind: SellerProfileKind): Promise<void> {
    await this.db.update(sellers).set({ profileKind: kind }).where(eq(sellers.id, sellerId));
  }

  async findByWallet(wallet: string): Promise<Seller | null> {
    const rows = await this.db.select().from(sellers).where(eq(sellers.wallet, wallet)).limit(1);
    // Must go through rowToSeller — the raw row carries payoutFieldsEncrypted/payoutFieldsJson but
    // not the parsed payoutFields; every other read path already does this,
    // and this is the SEP-10 login path, so skipping it would make the payout
    // reuse feature silently do nothing for wallet-logged-in sellers.
    return rows[0] ? rowToSeller(rows[0], this.piiKey, this.logger) : null;
  }

  async createIfAbsent(wallet: string): Promise<Seller> {
    const now = Date.now();
    await this.db
      .insert(sellers)
      .values({ id: newId("sel"), name: shortWallet(wallet), wallet, lastActiveAt: now, createdAt: now })
      .onConflictDoNothing({ target: sellers.wallet });
    const seller = await this.findByWallet(wallet);
    if (!seller) throw new Error(`failed to create or find seller for wallet ${wallet}`);
    return seller;
  }

  /**
   * Update seller's last_active_at timestamp. Throttled to at most once per hour
   * (throttleMs, default 3600_000) to keep high-frequency calls cheap.
   */
  async touchLastActive(sellerId: string, now = Date.now(), throttleMs = 3600_000): Promise<void> {
    await this.db
      .update(sellers)
      .set({ lastActiveAt: now })
      .where(
        and(
          eq(sellers.id, sellerId),
          or(
            isNull(sellers.lastActiveAt),
            lt(sellers.lastActiveAt, now - throttleMs),
          ),
        ),
      );
  }

  /**
   * Backfill on boot: for each row with non-null payout_fields_json and a configured key,
   * encrypt it into payout_fields_encrypted and null the plaintext.
   * Idempotent and never logs values.
   */
  async backfillLegacyPayoutFields(): Promise<void> {
    if (!this.piiKey) return;
    const legacyRows = await this.db
      .select({ id: sellers.id, payoutFieldsJson: sellers.payoutFieldsJson })
      .from(sellers)
      .where(isNotNull(sellers.payoutFieldsJson));

    for (const row of legacyRows) {
      if (!row.payoutFieldsJson) continue;
      const encrypted = encryptPii(row.payoutFieldsJson, this.piiKey);
      await this.db
        .update(sellers)
        .set({ payoutFieldsEncrypted: encrypted, payoutFieldsJson: null })
        .where(eq(sellers.id, row.id));
    }
  }
}

function shortWallet(wallet: string): string {
  return `${wallet.slice(0, 4)}…${wallet.slice(-4)}`;
}

function rowToWebhook(row: typeof webhooks.$inferSelect): Webhook {
  return {
    id: row.id,
    sellerId: row.sellerId,
    url: row.url,
    secretEncrypted: row.secretEncrypted,
    secretLast4: row.secretLast4,
    previousSecretEncrypted: row.previousSecretEncrypted,
    previousSecretLast4: row.previousSecretLast4,
    previousSecretExpiresAt: row.previousSecretExpiresAt,
    deletedAt: row.deletedAt,
    createdAt: row.createdAt,
  };
}

export class DrizzleWebhookRepository implements WebhookRepository {
  constructor(private readonly db: DB) {}

  async create(input: { sellerId: string; url: string; secret: string }): Promise<Webhook> {
    const row = {
      id: newId("whk"),
      sellerId: input.sellerId,
      url: input.url,
      secretEncrypted: encryptSecret(input.secret),
      secretLast4: last4(input.secret),
      previousSecretEncrypted: null,
      previousSecretLast4: null,
      previousSecretExpiresAt: null,
      deletedAt: null,
      createdAt: Date.now(),
    };
    await this.db.insert(webhooks).values(row);
    return rowToWebhook(row);
  }

  async listBySeller(sellerId: string): Promise<Webhook[]> {
    const rows = await this.db
      .select()
      .from(webhooks)
      .where(and(eq(webhooks.sellerId, sellerId), isNull(webhooks.deletedAt)));
    return rows.map(rowToWebhook);
  }

  async getById(id: string, sellerId: string, opts?: { includeDeleted?: boolean }): Promise<Webhook | null> {
    const conditions = [eq(webhooks.id, id), eq(webhooks.sellerId, sellerId)];
    if (!opts?.includeDeleted) conditions.push(isNull(webhooks.deletedAt));
    const rows = await this.db
      .select()
      .from(webhooks)
      .where(and(...conditions))
      .limit(1);
    return rows[0] ? rowToWebhook(rows[0]) : null;
  }

  /**
   * Unscoped lookup. Only the delivery worker uses this: it drains the queue
   * outside any request, so there is no seller in scope to check against.
   * Routes must keep using `getById`, which enforces ownership.
   */
  async findWebhookById(id: string): Promise<Webhook | null> {
    const rows = await this.db.select().from(webhooks).where(eq(webhooks.id, id)).limit(1);
    return rows[0] ? rowToWebhook(rows[0]) : null;
  }

  async rotateSecret(id: string, sellerId: string, newSecret: string, overlapMs: number): Promise<Webhook | null> {
    const existing = await this.getById(id, sellerId);
    if (!existing) return null;

    const updated = {
      secretEncrypted: encryptSecret(newSecret),
      secretLast4: last4(newSecret),
      previousSecretEncrypted: existing.secretEncrypted,
      previousSecretLast4: existing.secretLast4,
      previousSecretExpiresAt: Date.now() + overlapMs,
    };
    await this.db
      .update(webhooks)
      .set(updated)
      .where(and(eq(webhooks.id, id), eq(webhooks.sellerId, sellerId)));

    return { ...existing, ...updated };
  }

  async softDelete(id: string, sellerId: string): Promise<boolean> {
    const result = await this.db
      .update(webhooks)
      .set({ deletedAt: Date.now() })
      .where(and(eq(webhooks.id, id), eq(webhooks.sellerId, sellerId), isNull(webhooks.deletedAt)));
    return (result.rowsAffected ?? 0) > 0;
  }

  async recordDelivery(d: Omit<WebhookDelivery, "id" | "createdAt"> & { createdAt?: number }): Promise<void> {
    await this.db.insert(webhookDeliveries).values({
      id: newId("whd"),
      webhookId: d.webhookId,
      linkId: d.linkId,
      event: d.event,
      attempt: d.attempt,
      queueEntryId: d.queueEntryId,
      statusCode: d.statusCode,
      ok: d.ok,
      error: d.error,
      createdAt: d.createdAt ?? Date.now(),
    });
  }

  // ---------------------------------------------------------------------------
  // Queue operations
  // ---------------------------------------------------------------------------

  async enqueue(
    entry: Omit<WebhookQueueEntry, "attempts" | "status" | "lastStatusCode" | "lastError" | "updatedAt">,
  ): Promise<WebhookQueueEntry> {
    const now = Date.now();
    const row = {
      id: entry.id,
      webhookId: entry.webhookId,
      linkId: entry.linkId,
      event: entry.event,
      payload: entry.payload,
      attempts: 0,
      nextAttemptAt: entry.nextAttemptAt,
      status: "pending" as const,
      lastStatusCode: null,
      lastError: null,
      createdAt: entry.createdAt,
      updatedAt: now,
    };
    await this.db.insert(webhookQueue).values(row);
    return row;
  }

  /**
   * Claim up to `limit` pending rows whose next_attempt_at <= now.
   *
   * SQLite is single-writer, so the read-then-update within a single synchronous
   * call is safe against concurrent processes sharing the same file. For a
   * multi-process / Turso setup the `status = 'claimed'` write acts as an
   * optimistic lock: if two workers race, only one's UPDATE will match the row
   * (the other will find status ≠ 'pending' on the next SELECT and skip it).
   */
  async claimDue(now: number, limit: number): Promise<WebhookQueueEntry[]> {
    // 1. Find candidates.
    const candidates = await this.db
      .select()
      .from(webhookQueue)
      .where(
        and(
          eq(webhookQueue.status, "pending"),
          lte(webhookQueue.nextAttemptAt, now),
        ),
      )
      .limit(limit);

    if (candidates.length === 0) return [];

    const ids = candidates.map((r) => r.id);

    // 2. Atomically transition pending → claimed and take the affected rows
    //    straight off the UPDATE via RETURNING.
    //
    //    RETURNING is what makes this safe across instances: it yields exactly
    //    the rows *this* statement transitioned. Re-SELECTing status='claimed'
    //    afterwards would also match rows a concurrent worker had just claimed
    //    between our UPDATE and our SELECT, and both workers would deliver the
    //    same webhook.
    const claimed = await this.db
      .update(webhookQueue)
      .set({ status: "claimed", updatedAt: Date.now() })
      .where(
        and(
          inArray(webhookQueue.id, ids),
          eq(webhookQueue.status, "pending"),
        ),
      )
      .returning();

    return claimed.map(rowToQueueEntry);
  }

  async updateQueueEntry(
    id: string,
    patch: Pick<WebhookQueueEntry, "status" | "attempts" | "nextAttemptAt" | "lastStatusCode" | "lastError">,
  ): Promise<void> {
    await this.db
      .update(webhookQueue)
      .set({
        status: patch.status,
        attempts: patch.attempts,
        nextAttemptAt: patch.nextAttemptAt,
        lastStatusCode: patch.lastStatusCode,
        lastError: patch.lastError,
        updatedAt: Date.now(),
      })
      .where(eq(webhookQueue.id, id));
  }

  async reclaimStale(claimedBefore: number): Promise<number> {
    const released = await this.db
      .update(webhookQueue)
      .set({ status: "pending", updatedAt: Date.now() })
      .where(and(eq(webhookQueue.status, "claimed"), lt(webhookQueue.updatedAt, claimedBefore)))
      .returning();
    return released.length;
  }

  async countPending(): Promise<number> {
    const rows = await this.db
      .select({ id: webhookQueue.id })
      .from(webhookQueue)
      .where(inArray(webhookQueue.status, ["pending", "claimed"]));
    return rows.length;
  }

  async findQueueEntry(id: string): Promise<WebhookQueueEntry | null> {
    const rows = await this.db
      .select()
      .from(webhookQueue)
      .where(eq(webhookQueue.id, id))
      .limit(1);
    return rows[0] ? rowToQueueEntry(rows[0]) : null;
  }

  async listDeliveries(
    webhookId: string,
    sellerId: string,
    opts: { limit: number; cursor?: string | null },
  ): Promise<{ deliveries: WebhookDelivery[]; nextCursor: string | null }> {
    // Ownership check — a merchant may only read deliveries for their own
    // webhook. Deleted webhooks are included on purpose: history must stay
    // visible after an endpoint is removed.
    const owned = await this.getById(webhookId, sellerId, { includeDeleted: true });
    if (!owned) return { deliveries: [], nextCursor: null };

    const cursor = opts.cursor ? decodeDeliveryCursor(opts.cursor) : null;
    const conditions = [eq(webhookDeliveries.webhookId, webhookId)];
    if (cursor !== null) {
      conditions.push(
        or(
          lt(webhookDeliveries.createdAt, cursor.createdAt),
          and(
            eq(webhookDeliveries.createdAt, cursor.createdAt),
            lt(webhookDeliveries.id, cursor.id),
          ),
        )!,
      );
    }

    // Fetch one extra row to know whether there's a next page.
    const rows = await this.db
      .select()
      .from(webhookDeliveries)
      .where(and(...conditions))
      .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
      .limit(opts.limit + 1);

    const page = rows.slice(0, opts.limit);
    const last = page[page.length - 1];
    const nextCursor = rows.length > opts.limit && last ? encodeDeliveryCursor(last.createdAt, last.id) : null;

    return { deliveries: page, nextCursor };
  }

  async listDeliveriesByLinkId(linkId: string): Promise<WebhookDelivery[]> {
    const rows = await this.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.linkId, linkId))
      .orderBy(webhookDeliveries.createdAt);
    return rows.map((r) => ({
      id: r.id,
      webhookId: r.webhookId,
      linkId: r.linkId,
      event: r.event,
      attempt: r.attempt,
      queueEntryId: r.queueEntryId,
      statusCode: r.statusCode,
      ok: r.ok,
      error: r.error,
      createdAt: r.createdAt,
    }));
  }
}

type QueueRow = typeof webhookQueue.$inferSelect;

function rowToQueueEntry(row: QueueRow): WebhookQueueEntry {
  return {
    id: row.id,
    webhookId: row.webhookId,
    linkId: row.linkId,
    event: row.event,
    payload: row.payload,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt,
    status: row.status as WebhookQueueEntry["status"],
    lastStatusCode: row.lastStatusCode,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function encodeDeliveryCursor(createdAt: number, id: string): string {
  return Buffer.from(`${createdAt}:${id}`, "utf8").toString("base64url");
}

export function decodeDeliveryCursor(cursor: string): { createdAt: number; id: string } {
  let text: string;
  try {
    text = Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    throw new InvalidCursorError();
  }
  const idx = text.indexOf(":");
  if (idx === -1) {
    throw new InvalidCursorError();
  }
  const createdAt = Number(text.slice(0, idx));
  const id = text.slice(idx + 1);
  if (!Number.isFinite(createdAt) || !id) {
    throw new InvalidCursorError();
  }
  return { createdAt, id };
}

export class DrizzleWatcherStateRepository implements WatcherStateRepository {
  constructor(private readonly db: DB) {}

  async getCursor(account: string): Promise<string | null> {
    const rows = await this.db
      .select()
      .from(watcherCursors)
      .where(eq(watcherCursors.account, account))
      .limit(1);
    return rows[0]?.cursor ?? null;
  }

  async setCursor(account: string, cursor: string): Promise<void> {
    await this.db
      .insert(watcherCursors)
      .values({ account, cursor, updatedAt: Date.now() })
      .onConflictDoUpdate({
        target: watcherCursors.account,
        set: { cursor, updatedAt: Date.now() },
      });
  }

  async isProcessed(txHash: string, operationId: string): Promise<boolean> {
    const rows = await this.db
      .select({ txHash: processedTx.txHash })
      .from(processedTx)
      .where(
        and(
          eq(processedTx.txHash, txHash),
          // Exact operation already recorded, OR a pre-migration row marked
          // the whole transaction (operation_id NULL) — see schema.ts.
          or(eq(processedTx.operationId, operationId), isNull(processedTx.operationId)),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async markProcessed(txHash: string, operationId: string, linkId: string | null): Promise<void> {
    await this.db
      .insert(processedTx)
      .values({ txHash, operationId, linkId, createdAt: Date.now() })
      .onConflictDoNothing({ target: [processedTx.txHash, processedTx.operationId] });
  }
}

export class DrizzleTokenRevocationRepository implements TokenRevocationRepository {
  constructor(private readonly db: DB) {}

  async revoke(jti: string, expiresAt: number): Promise<void> {
    await this.db
      .insert(revokedTokens)
      .values({ jti, expiresAt, revokedAt: Date.now() })
      .onConflictDoNothing();
  }

  async isRevoked(jti: string): Promise<boolean> {
    const rows = await this.db.select({ jti: revokedTokens.jti }).from(revokedTokens).where(eq(revokedTokens.jti, jti)).limit(1);
    return rows.length > 0;
  }

  async sweepExpired(now: number): Promise<void> {
    await this.db.delete(revokedTokens).where(lt(revokedTokens.expiresAt, now));
  }
}

type OffRampQuoteRow = typeof offrampQuotes.$inferSelect;
type OffRampJobRow = typeof offrampJobs.$inferSelect;

function rowToQuote(row: OffRampQuoteRow): StoredOffRampQuote {
  return {
    quoteId: row.quoteId,
    linkId: row.linkId,
    sellAsset: { code: row.sellAssetCode, issuer: row.sellAssetIssuer ?? null },
    sellAmount: row.sellAmount,
    buyCurrency: row.buyCurrency,
    price: row.price,
    withdrawType: row.withdrawType ?? undefined,
    ...(row.quotedRate !== null &&
    row.quotedTargetAmount !== null &&
    row.quotedFeeAmount !== null &&
    row.quotedNetTargetAmount !== null
      ? {
          quotedAmounts: {
            rate: row.quotedRate,
            targetAmount: row.quotedTargetAmount,
            feeAmount: row.quotedFeeAmount,
            feeSource: row.quotedFeeSource === "anchor" ? ("anchor" as const) : ("estimated" as const),
            netTargetAmount: row.quotedNetTargetAmount,
            quoteKind: row.quotedKind === "indicative" ? ("indicative" as const) : ("firm" as const),
          },
        }
      : {}),
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

function rowToJob(row: OffRampJobRow): StoredOffRampJob {
  return {
    jobId: row.jobId,
    linkId: row.linkId,
    anchor: row.anchor,
    sellerId: row.sellerId ?? null,
    account: row.account ?? null,
    targetCurrency: row.targetCurrency,
    targetAmount: row.targetAmount,
    rate: row.rate,
    status: row.status as StoredOffRampJob["status"],
    externalStatus: row.externalStatus ?? null,
    lastError: row.lastError ?? null,
    sellAsset: row.sellAssetCode ? { code: row.sellAssetCode, issuer: row.sellAssetIssuer ?? null } : null,
    sellAmount: row.sellAmount ?? null,
    transfer: row.transferJson ? (JSON.parse(row.transferJson) as WithdrawTransfer) : null,
    lastPollError: row.lastPollError ?? null,
    lastPollErrorAt: row.lastPollErrorAt ?? null,
    lastPollReason: row.lastPollReason ?? null,
    transferNotifiedAt: row.transferNotifiedAt ?? null,
    sellerTxHash: row.sellerTxHash ?? null,
    amountIn: row.amountIn ?? null,
    amountFee: row.amountFee ?? null,
    stellarTransactionId: row.stellarTransactionId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Off-ramp quotes and jobs — money-adjacent state that must survive a restart. */
export class DrizzleOffRampStateRepository implements OffRampStateRepository {
  constructor(private readonly db: DB) {}

  async saveQuote(quote: StoredOffRampQuote): Promise<void> {
    await this.db.insert(offrampQuotes).values({
      quoteId: quote.quoteId,
      linkId: quote.linkId,
      sellAssetCode: quote.sellAsset.code,
      sellAssetIssuer: quote.sellAsset.issuer,
      sellAmount: quote.sellAmount,
      buyCurrency: quote.buyCurrency,
      price: quote.price,
      withdrawType: quote.withdrawType ?? null,
      quotedRate: quote.quotedAmounts?.rate ?? null,
      quotedTargetAmount: quote.quotedAmounts?.targetAmount ?? null,
      quotedFeeAmount: quote.quotedAmounts?.feeAmount ?? null,
      quotedFeeSource: quote.quotedAmounts?.feeSource ?? null,
      quotedNetTargetAmount: quote.quotedAmounts?.netTargetAmount ?? null,
      quotedKind: quote.quotedAmounts?.quoteKind ?? null,
      expiresAt: quote.expiresAt,
      createdAt: quote.createdAt,
    });
  }

  async getQuote(quoteId: string): Promise<StoredOffRampQuote | null> {
    const rows = await this.db.select().from(offrampQuotes).where(eq(offrampQuotes.quoteId, quoteId)).limit(1);
    return rows[0] ? rowToQuote(rows[0]) : null;
  }

  async saveJob(job: StoredOffRampJob): Promise<void> {
    await this.db.insert(offrampJobs).values({
      jobId: job.jobId,
      linkId: job.linkId,
      anchor: job.anchor,
      sellerId: job.sellerId,
      account: job.account,
      targetCurrency: job.targetCurrency,
      targetAmount: job.targetAmount,
      rate: job.rate,
      status: job.status,
      externalStatus: job.externalStatus,
      lastError: job.lastError,
      sellAssetCode: job.sellAsset?.code ?? null,
      sellAssetIssuer: job.sellAsset?.issuer ?? null,
      sellAmount: job.sellAmount ?? null,
      transferJson: job.transfer ? JSON.stringify(job.transfer) : null,
      lastPollError: job.lastPollError ?? null,
      lastPollErrorAt: job.lastPollErrorAt ?? null,
      lastPollReason: job.lastPollReason ?? null,
      transferNotifiedAt: job.transferNotifiedAt,
      sellerTxHash: job.sellerTxHash ?? null,
      amountIn: job.amountIn ?? null,
      amountFee: job.amountFee ?? null,
      stellarTransactionId: job.stellarTransactionId ?? null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    });
  }

  async getJob(jobId: string): Promise<StoredOffRampJob | null> {
    const rows = await this.db.select().from(offrampJobs).where(eq(offrampJobs.jobId, jobId)).limit(1);
    return rows[0] ? rowToJob(rows[0]) : null;
  }

  /** Jobs created in [from, to] (epoch ms, inclusive), oldest first. Read-only; feeds the reconciliation report. */
  async listJobsCreatedBetween(from: number, to: number): Promise<StoredOffRampJob[]> {
    const rows = await this.db
      .select()
      .from(offrampJobs)
      .where(and(gte(offrampJobs.createdAt, from), lte(offrampJobs.createdAt, to)))
      .orderBy(asc(offrampJobs.createdAt));
    return rows.map(rowToJob);
  }

  async updateJob(
    jobId: string,
    patch: Partial<Pick<StoredOffRampJob, "targetAmount" | "status" | "externalStatus" | "lastError" | "transfer" | "transferNotifiedAt" | "lastPollError" | "lastPollErrorAt" | "lastPollReason" | "sellerTxHash" | "amountIn" | "amountFee" | "stellarTransactionId">>,
  ): Promise<void> {
    const { transfer, ...columns } = patch;
    await this.db
      .update(offrampJobs)
      .set({
        ...columns,
        // `undefined` leaves the stored instructions alone; only an explicit
        // value (or null) rewrites them.
        ...(transfer !== undefined ? { transferJson: transfer ? JSON.stringify(transfer) : null } : {}),
        updatedAt: Date.now(),
      })
      .where(eq(offrampJobs.jobId, jobId));
  }
}

type SellerKycRow = typeof sellerKyc.$inferSelect;

/**
 * Seller-level SEP-12 KYC state. `fieldsEncrypted` is the seller's submitted
 * PII (name, email, address, ...) — encrypted with `keyring` before it ever
 * touches the database, decrypted only in-process when read back.
 */
export class DrizzleKycRepository implements KycRepository {
  constructor(
    private readonly db: DB,
    private readonly keyring: Buffer | PiiKeyring,
  ) {}

  private rowToRecord(row: SellerKycRow): KycRecord {
    return {
      sellerId: row.sellerId,
      anchorDomain: row.anchorDomain,
      ...(row.kycType === "" ? {} : { type: row.kycType }),
      account: row.account ?? null,
      customerId: row.customerId ?? null,
      status: row.status as KycStatus,
      requiredFields: JSON.parse(row.requiredFields) as KycFieldSpec[],
      providedFields: JSON.parse(decryptPii(row.fieldsEncrypted, this.keyring)) as Record<string, string>,
      providedFieldStatus: row.providedFieldStatus ? JSON.parse(row.providedFieldStatus) as ProvidedFieldStatus[] : [],
      sentFields: row.sentFields ? JSON.parse(row.sentFields) as string[] : [],
      callbackTokenHash: row.callbackTokenHash ?? null,
      message: row.message ?? null,
      lastSyncedAt: row.lastSyncedAt ?? null,
      updatedAt: row.updatedAt,
    };
  }

  async get(sellerId: string, anchorDomain: string, type?: string | null): Promise<KycRecord | null> {
    const rows = await this.db
      .select()
      .from(sellerKyc)
      .where(
        and(
          eq(sellerKyc.sellerId, sellerId),
          eq(sellerKyc.anchorDomain, anchorDomain),
          eq(sellerKyc.kycType, type ?? ""),
        ),
      )
      .limit(1);
    return rows[0] ? this.rowToRecord(rows[0]) : null;
  }

  /** Every anchor's KYC row for the seller, decrypted (privacy export). */
  async list(sellerId: string): Promise<KycRecord[]> {
    const rows = await this.db
      .select()
      .from(sellerKyc)
      .where(eq(sellerKyc.sellerId, sellerId))
      .orderBy(asc(sellerKyc.anchorDomain), asc(sellerKyc.kycType));
    return rows.map((row) => this.rowToRecord(row));
  }

  async delete(sellerId: string, anchorDomain?: string): Promise<void> {
    await this.db
      .delete(sellerKyc)
      .where(
        anchorDomain === undefined
          ? eq(sellerKyc.sellerId, sellerId)
          : and(eq(sellerKyc.sellerId, sellerId), eq(sellerKyc.anchorDomain, anchorDomain)),
      );
  }

  async getByCallbackTokenHash(tokenHash: string): Promise<KycRecord | null> {
    const rows = await this.db.select().from(sellerKyc).where(eq(sellerKyc.callbackTokenHash, tokenHash)).limit(1);
    return rows[0] ? this.rowToRecord(rows[0]) : null;
  }

  async save(record: KycRecord): Promise<void> {
    const binaryFieldNames = new Set(
      record.requiredFields.filter((f) => f.type === "binary").map((f) => f.name),
    );
    for (const key of Object.keys(record.providedFields)) {
      if (binaryFieldNames.has(key)) {
        throw new Error(`Binary field ${key} must never be persisted in KYC providedFields`);
      }
    }

    const row = {
      sellerId: record.sellerId,
      anchorDomain: record.anchorDomain,
      kycType: record.type ?? "",
      account: record.account,
      customerId: record.customerId,
      status: record.status,
      requiredFields: JSON.stringify(record.requiredFields),
      fieldsEncrypted: encryptPii(JSON.stringify(record.providedFields), this.keyring),
      providedFieldStatus: record.providedFieldStatus?.length ? JSON.stringify(record.providedFieldStatus) : null,
      sentFields: record.sentFields?.length ? JSON.stringify(record.sentFields) : null,
      callbackTokenHash: record.callbackTokenHash ?? null,
      message: record.message,
      lastSyncedAt: record.lastSyncedAt,
      updatedAt: record.updatedAt,
    };
    await this.db
      .insert(sellerKyc)
      .values(row)
      .onConflictDoUpdate({ target: [sellerKyc.sellerId, sellerKyc.anchorDomain, sellerKyc.kycType], set: row });
  }

  async countNonPrimaryRows(): Promise<number> {
    const primaryId = Buffer.isBuffer(this.keyring)
      ? computeKeyId(this.keyring)
      : this.keyring.primary.id;
    const rows = await this.db.select({ fieldsEncrypted: sellerKyc.fieldsEncrypted }).from(sellerKyc);
    let count = 0;
    for (const r of rows) {
      if (getBlobKeyId(r.fieldsEncrypted) !== primaryId) {
        count++;
      }
    }
    return count;
  }
}

export interface KycProfileMigrationResult {
  /** `seller_kyc` rows examined. */
  rows: number;
  /** Profile fields inserted by this run. */
  migrated: number;
  /** Rows whose blob could not be decrypted or parsed (skipped, never fatal). */
  failed: number;
}

/**
 * Reusable, anchor-independent profile (issue 4.23): one encrypted value per
 * (seller, SEP-9 field). Field names are plaintext and are not PII; values are
 * encrypted with the same keyring as {@link DrizzleKycRepository}.
 *
 * Unknown field names and binary-typed fields are refused at this boundary, so
 * binary data is never persisted whatever the caller does (issue 3.13).
 */
export class DrizzleSellerProfileRepository implements SellerProfileRepository {
  constructor(
    private readonly db: DB,
    private readonly keyring: Buffer | PiiKeyring,
    private readonly now: () => number = Date.now,
  ) {}

  /** Maps a caller's field name (canonical or alias) to the canonical name, or throws. */
  private canonical(name: string): string {
    const entry = sep9Field(name);
    if (!entry) throw new ProfileFieldRejectedError(name, "unknown_field");
    if (entry.type === "binary") throw new ProfileFieldRejectedError(name, "binary_field");
    return entry.name;
  }

  async list(sellerId: string): Promise<ProfileField[]> {
    const rows = await this.db
      .select()
      .from(sellerProfile)
      .where(eq(sellerProfile.sellerId, sellerId))
      .orderBy(asc(sellerProfile.field));
    return rows.map((row) => ({
      field: row.field,
      value: decryptPii(row.valueEncrypted, this.keyring),
      source: row.source as ProfileFieldSource,
      updatedAt: row.updatedAt,
    }));
  }

  async upsert(
    sellerId: string,
    fields: Record<string, string>,
    source: ProfileFieldSource,
  ): Promise<void> {
    // Resolve every name first: one bad field must not leave the rest half-written.
    const wanted = new Map<string, string>();
    for (const [name, value] of Object.entries(fields)) wanted.set(this.canonical(name), value);
    if (wanted.size === 0) return;

    const existing = new Map(
      (await this.list(sellerId)).map((f) => [f.field, f.value] as const),
    );
    const now = this.now();
    for (const [field, value] of wanted) {
      if (existing.get(field) === value) continue; // unchanged: keep updated_at and source
      const row = {
        sellerId,
        field,
        valueEncrypted: encryptPii(value, this.keyring),
        source,
        updatedAt: now,
      };
      await this.db
        .insert(sellerProfile)
        .values(row)
        .onConflictDoUpdate({ target: [sellerProfile.sellerId, sellerProfile.field], set: row });
    }
  }

  async remove(sellerId: string, fields: string[]): Promise<void> {
    const names = fields.map((name) => sep9Field(name)?.name ?? name);
    if (names.length === 0) return;
    await this.db
      .delete(sellerProfile)
      .where(and(eq(sellerProfile.sellerId, sellerId), inArray(sellerProfile.field, names)));
  }

  async removeAll(sellerId: string): Promise<void> {
    await this.db.delete(sellerProfile).where(eq(sellerProfile.sellerId, sellerId));
  }

  /**
   * One-time, idempotent boot migration: lifts the known SEP-9 keys out of each
   * `seller_kyc.fields_encrypted` blob into the profile with source
   * `migrated_from_seller_kyc`, but only for fields the seller has no profile row
   * for yet, so it never overwrites a value the seller entered and a second run
   * inserts nothing. Returns counts only; values are never logged or returned.
   */
  async migrateFromSellerKyc(): Promise<KycProfileMigrationResult> {
    const kycRows = await this.db
      .select({
        sellerId: sellerKyc.sellerId,
        fieldsEncrypted: sellerKyc.fieldsEncrypted,
        updatedAt: sellerKyc.updatedAt,
      })
      .from(sellerKyc);

    const result: KycProfileMigrationResult = { rows: kycRows.length, migrated: 0, failed: 0 };
    for (const row of kycRows) {
      let blob: unknown;
      try {
        blob = JSON.parse(decryptPii(row.fieldsEncrypted, this.keyring));
      } catch {
        result.failed++;
        continue;
      }
      if (typeof blob !== "object" || blob === null || Array.isArray(blob)) {
        result.failed++;
        continue;
      }
      for (const [name, value] of Object.entries(blob as Record<string, unknown>)) {
        const entry = sep9Field(name);
        if (!entry || entry.type === "binary" || typeof value !== "string" || value === "") continue;
        const inserted = await this.db
          .insert(sellerProfile)
          .values({
            sellerId: row.sellerId,
            field: entry.name,
            valueEncrypted: encryptPii(value, this.keyring),
            source: "migrated_from_seller_kyc",
            updatedAt: row.updatedAt,
          })
          .onConflictDoNothing({ target: [sellerProfile.sellerId, sellerProfile.field] });
        result.migrated += inserted.rowsAffected;
      }
    }
    return result;
  }
}

/**
 * Grace period after expiration before an anchor session row is swept at rest.
 * A grace period of 24h keeps "your session expired" distinguishable from
 * "never connected" for the dashboard reconnection prompt.
 */
export const ANCHOR_SESSION_SWEEP_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Sellers' SEP-10 sessions with the anchor. The token is a bearer credential,
 * so it is stored encrypted with the same key as webhook secrets and only
 * decrypted in-process when a call to the anchor needs it.
 */
export class DrizzleAnchorSessionRepository implements AnchorSessionRepository {
  constructor(
    private readonly db: DB,
    private readonly logger?: Logger,
  ) {}

  async get(sellerId: string, anchorDomain: string): Promise<AnchorSession | null> {
    const rows = await this.db
      .select()
      .from(anchorSessions)
      .where(and(eq(anchorSessions.sellerId, sellerId), eq(anchorSessions.anchorDomain, anchorDomain)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    let token: string;
    try {
      token = decryptSecret(row.tokenEncrypted);
    } catch {
      // The row was written under a different WEBHOOK_SECRET_ENCRYPTION_KEY
      // (or is corrupt), so the token can never be read again. Drop it and
      // answer "no session": callers then raise AnchorAuthRequiredError and the
      // seller is asked to reconnect, instead of every anchor call returning a
      // 500. No token material is logged.
      this.logger?.warn(
        { event: "anchor_session.undecryptable", sellerId, anchorDomain },
        "stored anchor session could not be decrypted; dropping it",
      );
      await this.delete(sellerId, anchorDomain);
      return null;
    }
    return {
      sellerId: row.sellerId,
      anchorDomain: row.anchorDomain,
      account: row.account,
      token,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
    };
  }

  async save(session: AnchorSession): Promise<void> {
    const row = {
      sellerId: session.sellerId,
      anchorDomain: session.anchorDomain,
      account: session.account,
      tokenEncrypted: encryptSecret(session.token),
      expiresAt: session.expiresAt,
      createdAt: session.createdAt,
    };
    await this.db
      .insert(anchorSessions)
      .values(row)
      .onConflictDoUpdate({ target: [anchorSessions.sellerId, anchorSessions.anchorDomain], set: row });
  }

  /**
   * Which anchors the seller is connected to. Selects only the non-secret
   * columns: the bearer token is never read, let alone returned (privacy export).
   */
  async listBySeller(
    sellerId: string,
  ): Promise<{ anchorDomain: string; account: string; expiresAt: number }[]> {
    return this.db
      .select({
        anchorDomain: anchorSessions.anchorDomain,
        account: anchorSessions.account,
        expiresAt: anchorSessions.expiresAt,
      })
      .from(anchorSessions)
      .where(eq(anchorSessions.sellerId, sellerId))
      .orderBy(asc(anchorSessions.anchorDomain));
  }

  async delete(sellerId: string, anchorDomain: string): Promise<void> {
    await this.db
      .delete(anchorSessions)
      .where(and(eq(anchorSessions.sellerId, sellerId), eq(anchorSessions.anchorDomain, anchorDomain)));
  }

  async deleteAllForSeller(sellerId: string): Promise<number> {
    const res = await this.db
      .delete(anchorSessions)
      .where(eq(anchorSessions.sellerId, sellerId));
    return res.rowsAffected ?? 0;
  }

  /**
   * Delete anchor session rows that expired longer than graceMs ago.
   *
   * @param now Current timestamp in epoch ms.
   * @param graceMs Minimum elapsed ms past expiresAt before deletion.
   * @returns The number of deleted rows.
   */
  async sweepExpired(now: number, graceMs: number = ANCHOR_SESSION_SWEEP_GRACE_MS): Promise<number> {
    const cutoff = now - graceMs;
    const res = await this.db
      .delete(anchorSessions)
      .where(lt(anchorSessions.expiresAt, cutoff));
    return res.rowsAffected ?? 0;
  }
}

function rowToTelemetry(row: typeof offrampTelemetry.$inferSelect): OffRampTelemetryRow {
  return {
    id: row.id,
    anchorDomain: row.anchorDomain,
    corridor: row.corridor,
    sellAsset: row.sellAsset,
    sellAmount: row.sellAmount,
    indicativeRate: row.indicativeRate,
    quotedRate: row.quotedRate,
    quotedAt: row.quotedAt,
    initiatedAt: row.initiatedAt,
    settledAt: row.settledAt,
    effectiveRate: row.effectiveRate,
    feeAmount: row.feeAmount,
    status: row.status as OffRampTelemetryStatus,
    failureReason: row.failureReason,
  };
}

/** nearest-rank percentile over an ascending-sorted array; null on empty input. */
function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.max(0, Math.ceil(p * sortedAsc.length) - 1);
  return sortedAsc[idx] ?? null;
}

/**
 * Persistence for passive off-ramp telemetry (issue #20, 3.8). `upsert` is
 * keyed by `id` — one row per cash-out, replaced in place as it progresses
 * through quoted -> initiated -> settled / failed. No product surface reads
 * this except the operator-only /telemetry routes.
 */
export class DrizzleOfframpTelemetryRepository implements OffRampTelemetryRepository {
  constructor(private readonly db: DB) {}

  async get(id: string): Promise<OffRampTelemetryRow | null> {
    const rows = await this.db
      .select()
      .from(offrampTelemetry)
      .where(eq(offrampTelemetry.id, id))
      .limit(1);
    return rows[0] ? rowToTelemetry(rows[0]) : null;
  }

  async upsert(row: OffRampTelemetryRow): Promise<void> {
    const dbRow: typeof offrampTelemetry.$inferInsert = {
      id: row.id,
      anchorDomain: row.anchorDomain,
      corridor: row.corridor,
      sellAsset: row.sellAsset,
      sellAmount: row.sellAmount,
      indicativeRate: row.indicativeRate,
      quotedRate: row.quotedRate,
      quotedAt: row.quotedAt,
      initiatedAt: row.initiatedAt,
      settledAt: row.settledAt,
      effectiveRate: row.effectiveRate,
      feeAmount: row.feeAmount,
      status: row.status,
      failureReason: row.failureReason,
    };
    await this.db
      .insert(offrampTelemetry)
      .values(dbRow)
      .onConflictDoUpdate({ target: offrampTelemetry.id, set: dbRow });
  }

  async all(): Promise<OffRampTelemetryRow[]> {
    const rows = await this.db.select().from(offrampTelemetry);
    return rows.map(rowToTelemetry);
  }

  async summary(): Promise<OffRampTelemetrySummary[]> {
    const rows = await this.all();
    const groups = new Map<string, OffRampTelemetryRow[]>();
    for (const r of rows) {
      const key = `${r.anchorDomain} ${r.corridor}`;
      const list = groups.get(key);
      if (list) list.push(r);
      else groups.set(key, [r]);
    }

    const out: OffRampTelemetrySummary[] = [];
    for (const [key, list] of groups) {
      const [anchorDomain, corridor] = key.split(" ") as [string, string];
      const settled = list.filter((r) => r.status === "settled");
      const failed = list.filter((r) => r.status === "failed");
      const latencies = settled
        .filter((r): r is OffRampTelemetryRow & { initiatedAt: number; settledAt: number } =>
          r.initiatedAt !== null && r.settledAt !== null,
        )
        .map((r) => r.settledAt - r.initiatedAt)
        .sort((a, b) => a - b);
      const spreads = settled
        .filter((r) => r.effectiveRate !== null)
        .map((r) => (Number(r.quotedRate) - Number(r.effectiveRate)) / Number(r.quotedRate));

      out.push({
        anchorDomain,
        corridor,
        count: list.length,
        settledCount: settled.length,
        failedCount: failed.length,
        latencyP50Ms: percentile(latencies, 0.5),
        latencyP95Ms: percentile(latencies, 0.95),
        meanSpread: spreads.length > 0 ? spreads.reduce((a, b) => a + b, 0) / spreads.length : null,
      });
    }
    return out;
  }
}

export interface ApiKey {
  id: string;
  sellerId: string;
  name: string;
  /** Lookup prefix of the plaintext key — safe to display / index. */
  prefix: string;
  /** scrypt hash of the full plaintext key. The plaintext is never stored. */
  hash: string;
  scopes: ApiKeyScope[];
  lastUsedAt: number | null;
  createdAt: number;
  revokedAt: number | null;
}

type ApiKeyRow = typeof apiKeys.$inferSelect;

function rowToApiKey(row: ApiKeyRow): ApiKey {
  return {
    id: row.id,
    sellerId: row.sellerId,
    name: row.name,
    prefix: row.prefix,
    hash: row.hash,
    scopes: decodeScopesFromDb(row.scopes),
    lastUsedAt: row.lastUsedAt ?? null,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt ?? null,
  };
}

/**
 * Persistence for scoped API keys (issue #40, 6.3).
 *
 * Prefix lookup: the auth middleware pre-filters on the lookup prefix (cheap,
 * indexed) before spending a full scrypt verify, and only ever sees hashes.
 */
export class DrizzleApiKeyRepository {
  constructor(private readonly db: DB) {}

  async create(input: {
    sellerId: string;
    name: string;
    prefix: string;
    hash: string;
    scopes: ApiKeyScope[];
  }): Promise<ApiKey> {
    const now = Date.now();
    const row: ApiKeyRow = {
      id: newId("ak"),
      sellerId: input.sellerId,
      name: input.name,
      prefix: input.prefix,
      hash: input.hash,
      scopes: encodeScopesForDb(input.scopes),
      lastUsedAt: null,
      createdAt: now,
      revokedAt: null,
    };
    await this.db.insert(apiKeys).values(row);
    return rowToApiKey(row);
  }

  /** Find all keys (active or not) for a seller. */
  async listBySeller(sellerId: string): Promise<ApiKey[]> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.sellerId, sellerId));
    return rows.map(rowToApiKey).sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Find a non-revoked key by its lookup prefix for fast pre-filtering before
   * the expensive scrypt verify. Returns null when no active key with that
   * prefix exists (saves the scrypt round-trip for unknown prefixes).
   */
  async findActiveByPrefix(prefix: string): Promise<ApiKey | null> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.prefix, prefix))
      .limit(10); // prefix is not guaranteed unique; verify hash for all matches
    const active = rows.filter((r) => r.revokedAt === null).map(rowToApiKey);
    return active[0] ?? null;
  }

  /**
   * Same as findActiveByPrefix but returns all non-revoked rows sharing the
   * prefix (extremely unlikely >1, but correct to check all before failing).
   */
  async findAllActiveByPrefix(prefix: string): Promise<ApiKey[]> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.prefix, prefix))
      .limit(10);
    return rows.filter((r) => r.revokedAt === null).map(rowToApiKey);
  }

  async findById(id: string): Promise<ApiKey | null> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.id, id))
      .limit(1);
    return rows[0] ? rowToApiKey(rows[0]) : null;
  }

  /** Soft-delete: set revokedAt to now. */
  async revoke(id: string): Promise<void> {
    await this.db
      .update(apiKeys)
      .set({ revokedAt: Date.now() })
      .where(eq(apiKeys.id, id));
  }

  /**
   * Fire-and-forget last_used_at update. Call after a successful verification;
   * the promise is intentionally not awaited on the hot path so auth latency
   * is not affected by a DB round-trip. Returns the promise so the caller can
   * attach a `.catch()` (an unhandled rejection would take the process down).
   */
  touchLastUsed(id: string): Promise<unknown> {
    return this.db
      .update(apiKeys)
      .set({ lastUsedAt: Date.now() })
      .where(eq(apiKeys.id, id));
  }
}

export interface InvoiceCounterRepository {
  next(sellerId: string): Promise<number>;
}

export class DrizzleInvoiceCounterRepository implements InvoiceCounterRepository {
  constructor(private readonly db: DB) {}

  async next(sellerId: string): Promise<number> {
    const [row] = await this.db
      .insert(invoiceCounters)
      .values({ sellerId, lastNumber: 1 })
      .onConflictDoUpdate({
        target: invoiceCounters.sellerId,
        set: { lastNumber: sql`${invoiceCounters.lastNumber} + 1` },
      })
      .returning({ lastNumber: invoiceCounters.lastNumber });
    if (!row) {
      throw new Error(`Failed to allocate invoice number for seller ${sellerId}`);
    }
    return row.lastNumber;
  }
}

