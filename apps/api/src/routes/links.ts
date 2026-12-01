import { z } from "zod";
import { Hono, type MiddlewareHandler } from "hono";
import {
  createLinkSchema,
  cashOutSchema,
  cashOutQuoteQuerySchema,
  transferSentSchema,
  submitPaymentSchema,
  linkRefundSummary,
  submitRefundSchema,
  OffRampDisabledError,
  type LinkPaymentRecord,
  type PaymentLink,
} from "@checkout/core";
import type { Container } from "../services/container";
import { HttpError } from "../services/link-service";
import { paidWithFor, paidWithLabel, type PaidWithEntry } from "../services/paid-with";
import { buildAuthMiddleware, requireScope, type AuthVariables } from "../middleware/auth";
import { idempotency } from "../middleware/idempotency";
import { getLogger } from "../request-context";
import { env } from "../env";
import { refundsGate } from "../middleware/refunds-gate";

// The body of POST /links/:id/refunds (issue 4.59). The amount and the memo are
// checked for meaning by the service; this only fixes the shape.
const prepareRefundSchema = z
  .object({
    payment: z.string().min(3).max(200),
    amount: z.string().min(1).max(40),
    memo: z.string().min(1).max(64).optional(),
    memoType: z.enum(["text", "id", "hash"]).optional(),
  })
  .strict();

/** The refund-facing shape of a recorded payment. Legacy rows have no operation id. */
function toRefundPaymentView(payment: LinkPaymentRecord) {
  return {
    linkId: payment.linkId,
    txHash: payment.txHash,
    operationId: payment.operationId || null,
    payer: payment.payer,
    amount: payment.amount,
    asset: payment.asset,
    ledger: payment.ledger || null,
    createdAt: payment.createdAt,
  };
}

async function refundSummaryFor(c: Container, linkId: string) {
  const [payments, refunds] = await Promise.all([
    c.links.listPaymentsForLink(linkId),
    // Through the service, which releases expired unsigned refunds first.
    c.service.listLinkRefunds(linkId),
  ]);
  return linkRefundSummary(payments, refunds);
}

export function linkRoutes(c: Container, strictRateLimit: MiddlewareHandler): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  // Applied per-route, NOT via app.use("*", ...). `GET /links/:id` is the
  // buyer-facing checkout fetch: the buyer paying an invoice is not the seller
  // and holds no session, and `apps/web/app/pay/[id]/page.tsx` renders it in a
  // server component with no cookie at all. Gating it would 401 every checkout.
  //
  // Accepts either a session (requireSeller, ALL_SCOPES) or a scoped API key
  // (issue #40): both resolve to the same seller context.
  const auth = buildAuthMiddleware({
    session: c.auth.session,
    sellers: c.sellers,
    revocations: c.auth.revocations,
    apiKeyRepo: c.apiKeys,
    allowedOrigins: c.auth.allowedOrigins,
  });

  // Idempotency is mounted after `auth` so it can scope stored responses to the
  // authenticated seller (issue #26).
  const idempotent = idempotency(c.db);

  // strictRateLimit runs BEFORE auth so unauthenticated floods are throttled
  // too — a limiter that only applies to valid sessions protects nothing.
  // Create a payment link.
  app.post("/", strictRateLimit, auth, idempotent, async (ctx) => {
    const log = getLogger(ctx);
    const parsed = createLinkSchema.safeParse(await safeJson(ctx));
    if (!parsed.success) {
      log.warn({ event: "link.create.invalid", issues: parsed.error.issues }, "invalid create-link body");
      return ctx.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    }
    try {
      const result = await c.service.createLink(ctx.get("seller").id, parsed.data);
      log.info({ event: "link.create.ok", linkId: result.link.id }, "link created");
      return ctx.json(result, 201);
    } catch (err) {
      if (err instanceof HttpError) {
        log.warn({ event: "link.create.error", error: err.message }, "create-link failed");
        return ctx.json({ error: err.message, ...err.extra }, err.status as 422);
      }
      throw err;
    }
  });

  // (linkId is included in the link.create.ok payload above so a grep on
  // `linkId` finds both the route-level `link.create.*` and the service-level
  // `link.created` events symmetrically, the same way POST /:id/cash-out
  // includes linkId in every route-level line.)

  // List the seller's links. Paid links carry their refund totals when refunds
  // are enabled, so the payments list can hide Refund once nothing is left
  // (issue 5.44) without a request per row.
  app.get("/", auth, async (ctx) => {
    const links = await c.service.listLinks(ctx.get("seller").id);
    if (!env.refundsEnabled) return ctx.json({ links });
    const withRefunds = await Promise.all(
      links.map(async (link) =>
        link.paidAmount
          ? { ...link, refundSummary: await refundSummaryFor(c, link.id) }
          : link,
      ),
    );
    return ctx.json({ links: withRefunds });
  });

  const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

  // CSV export of links for a date range.
  // NOTE: must be registered BEFORE /:id to avoid being shadowed by the wildcard.
  // Seller reconciliation export — gated, and scoped to the caller's own links.
  app.get("/export/csv", auth, requireScope("links:read"), async (ctx) => {
    const from = ctx.req.query("from");
    const to = ctx.req.query("to");

    let fromMs: number | undefined;
    if (from !== undefined) {
      const isoFrom = DATE_ONLY.test(from) ? `${from}T00:00:00.000Z` : from;
      fromMs = new Date(isoFrom).getTime();
      if (Number.isNaN(fromMs)) {
        return ctx.json({ error: "invalid_query", message: "unparsable 'from' date" }, 400);
      }
    }

    let toMs: number | undefined;
    if (to !== undefined) {
      const isoTo = DATE_ONLY.test(to) ? `${to}T23:59:59.999Z` : to;
      toMs = new Date(isoTo).getTime();
      if (Number.isNaN(toMs)) {
        return ctx.json({ error: "invalid_query", message: "unparsable 'to' date" }, 400);
      }
    }

    const links = await c.service.listLinks(ctx.get("seller").id);

    // Filter by date range if provided.
    let filtered = links;
    if (fromMs !== undefined) {
      filtered = filtered.filter((l) => l.createdAt >= fromMs);
    }
    if (toMs !== undefined) {
      filtered = filtered.filter((l) => l.createdAt <= toMs);
    }

    const rows = await Promise.all(
      filtered.map(async (l) =>
        linkToCsvRow(l, paidWithFor(await c.links.listPaymentsForLink(l.id))),
      ),
    );
    const csv = LINKS_CSV_HEADER + rows.join("\n");

    return ctx.newResponse(csv, 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="quay-links-export.csv"`,
    });
  });

  // Fetch one link plus its payment request (for the checkout page).
  // PUBLIC by design — the link id is the bearer capability, and the buyer must
  // be able to read this to pay.
  //
  // The response is an explicit whitelist, not the stored row. This used to
  // return the whole PaymentLink, which meant anyone holding a link id could
  // read the seller's realized FX rate, the indicative-vs-firm spread, and the
  // anchor fees they paid (offrampRate, offrampRateDelta, offrampFeeAmount,
  // offrampNetTargetAmount, …) plus the internal sellerId. None of that is
  // needed to pay an invoice. Seller-facing views use the gated
  // GET /:id/detail, which still returns everything.
  app.get("/:id", async (ctx) => {
    const result = await c.service.getLink(ctx.req.param("id"), { logger: getLogger(ctx) });
    if (!result) return ctx.json({ error: "not_found" }, 404);
    return ctx.json({
      link: toCheckoutView(result.link),
      request: result.request,
      // The checkout reads the path-payment switch from here, never from its
      // own env (issue 8.30).
      pay: { pathPayments: env.pathPaymentsEnabled, maxSlippageBps: env.pathPaymentsMaxSlippageBps },
    });
  });

  // Indicative off-ramp prices — SEP-38 GET /prices, no firm quote consumed.
  // Safe to call on every dashboard load (issue 3.5).
  // Optional query param: ?currency=NGN — when provided, the indicative rate for
  // that currency is persisted against the link for spread-delta telemetry.
  // Seller-only: this reads the seller's off-ramp corridor AND persists the
  // indicative rate against the link, so it must not be reachable with just a
  // link id.
  app.get("/:id/offramp-preview", auth, requireScope("links:read"), async (ctx) => {
    const currency = ctx.req.query("currency") ?? undefined;
    try {
      const owned = await c.service.getLink(ctx.req.param("id"));
      if (!owned) return ctx.json({ error: "not_found" }, 404);
      if (owned.link.sellerId !== ctx.get("seller").id) {
        // 404, not 403: telling a stranger "this exists but is not yours" confirms
        // the id and leaks the link's existence (issue #41).
        return ctx.json({ error: "not_found" }, 404);
      }
      const result = await c.service.getOfframpPreview(ctx.req.param("id"), currency);
      if (result === null) {
        // Adapter doesn't support indicative prices — return empty prices list
        // so the dashboard degrades gracefully.
        return ctx.json({ indicative: true, prices: [], sourceAmount: null });
      }
      return ctx.json(result);
    } catch (err) {
      if (err instanceof HttpError) return ctx.json({ error: err.message, ...err.extra }, err.status as 404 | 409 | 502);
      throw err;
    }
  });

  // Field descriptors + masked saved fields for the cash-out form (issue #32).
  // Seller-only: it returns the seller's own saved payout destination, so it is
  // gated and ownership-checked like the other seller routes — never reachable
  // with just a link id.
  // OFFRAMP=none refuses every adapter call. That is a permanent property of
  // the deployment, not an anchor outage, so it answers 501 rather than the
  // 502 an unreachable anchor gets — a client that retries a 502 would spin
  // forever on this one.
  const OFFRAMP_DISABLED_BODY = {
    error: "offramp_disabled",
    message: "This deployment has no cash-out leg. Payments settle directly to the seller's wallet.",
  } as const;

  app.get("/:id/offramp-requirements", auth, requireScope("links:read"), async (ctx) => {
    try {
      const owned = await c.service.getLink(ctx.req.param("id"));
      if (!owned) return ctx.json({ error: "not_found" }, 404);
      if (owned.link.sellerId !== ctx.get("seller").id) {
        // 404, not 403: telling a stranger "this exists but is not yours" confirms
        // the id and leaks the link's existence (issue #41).
        return ctx.json({ error: "not_found" }, 404);
      }
      // Optional ?currency=NGN picks the anchor that serves it when several are configured.
      const result = await c.service.getOfframpRequirements(ctx.req.param("id"), ctx.req.query("currency") ?? undefined);
      return ctx.json(result);
    } catch (err) {
      if (err instanceof OffRampDisabledError) return ctx.json(OFFRAMP_DISABLED_BODY, 501);
      if (err instanceof HttpError) return ctx.json({ error: err.message, ...err.extra }, err.status as 404 | 403 | 502);
      throw err;
    }
  });

  // Firm cash-out quote — gross/fee/net — without initiating anything (issue
  // 1.5). Seller-only: mirrors the ownership check on cash-out itself, since
  // this exercises the same KYC/health gates and hits the anchor for real.
  app.get("/:id/cash-out/quote", auth, requireScope("links:read"), async (ctx) => {
    const linkId = ctx.req.param("id");
    const rawTargetCurrency = ctx.req.query("targetCurrency");
    if (!rawTargetCurrency) return ctx.json({ error: "invalid_query", message: "targetCurrency is required" }, 400);

    const parsedQuery = cashOutQuoteQuerySchema.safeParse({
      targetCurrency: rawTargetCurrency,
      withdrawType: ctx.req.query("withdrawType") || undefined,
    });
    if (!parsedQuery.success) return ctx.json({ error: "invalid_query", issues: parsedQuery.error.issues }, 400);

    const { targetCurrency, withdrawType } = parsedQuery.data;
    try {
      const existing = await c.service.getLink(linkId);
      if (!existing) return ctx.json({ error: "not_found" }, 404);
      if (existing.link.sellerId !== ctx.get("seller").id) {
        // 404, not 403: telling a stranger "this exists but is not yours" confirms
        // the id and leaks the link's existence (issue #41).
        return ctx.json({ error: "not_found" }, 404);
      }
      const quote = await c.service.quoteCashOut(linkId, targetCurrency, withdrawType, {
        logger: getLogger(ctx),
        requestId: ctx.get("requestId"),
      });
      return ctx.json(quote);
    } catch (err) {
      if (err instanceof OffRampDisabledError) return ctx.json(OFFRAMP_DISABLED_BODY, 501);
      if (err instanceof HttpError) {
        return ctx.json({ error: err.message, ...err.extra }, err.status as 400 | 403 | 404 | 409 | 422 | 502);
      }
      throw err;
    }
  });

  // Seller-initiated cash-out to local currency.
  //
  // requireScope("offramp:initiate") is the point of that scope existing: it is
  // deliberately excluded from DEFAULT_SCOPES (see services/api-keys.ts) because
  // this route moves money, so a key must opt into it explicitly. Without the
  // guard mounted here, any key carrying only the default
  // links:read/links:write/webhooks:manage set could cash a paid link out — the
  // scope was documented and enforced nowhere.
  // Which assets this buyer can pay the link with, and how much of each (issue
  // 4.64). Public, like the submit route below: the caller is a buyer holding
  // a link. Strict-rate-limited, because every call is a path search on
  // Horizon. The answer is a price that stands for seconds, so nothing may
  // cache it, a refusal included.
  app.get("/:id/pay-options", strictRateLimit, async (ctx) => {
    ctx.header("Cache-Control", "no-store");
    try {
      const result = await c.service.getPayOptions(ctx.req.param("id"), ctx.req.query("account") ?? "", {
        logger: getLogger(ctx),
      });
      return ctx.json(result, 200);
    } catch (err) {
      if (err instanceof HttpError) {
        return ctx.json(
          { error: err.message, ...(err.extra ?? {}) },
          err.status as 400 | 404 | 409 | 501 | 502 | 503,
        );
      }
      throw err;
    }
  });

  // Relay a transaction the buyer signed in their own wallet (issue #31).
  // Public and strict-rate-limited: the payer is a buyer holding a link, not an
  // authenticated seller, so there is no account to gate on. The XDR itself is
  // validated in full by the service before anything reaches Horizon.
  app.post("/:id/submit", strictRateLimit, async (ctx) => {
    const parsed = submitPaymentSchema.safeParse(await safeJson(ctx));
    if (!parsed.success) return ctx.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    try {
      const result = await c.service.submitPayment(ctx.req.param("id"), parsed.data.signedXdr, {
        logger: ctx.get("logger"),
      });
      return ctx.json(result, 200);
    } catch (err) {
      if (err instanceof HttpError) {
        return ctx.json({ error: err.message, ...(err.extra ?? {}) }, err.status as 400 | 404 | 409 | 502 | 503);
      }
      throw err;
    }
  });

  app.post("/:id/cash-out", strictRateLimit, auth, requireScope("offramp:initiate"), idempotent, async (ctx) => {
    const log = getLogger(ctx);
    const linkId = ctx.req.param("id");
    const parsed = cashOutSchema.safeParse(await safeJson(ctx));
    if (!parsed.success) {
      log.warn({ event: "cashout.invalid", linkId, issues: parsed.error.issues }, "invalid cash-out body");
      return ctx.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    }
    log.info({ event: "cashout.request.received", linkId }, "cash-out request received");
    try {
      const existing = await c.service.getLink(linkId);
      if (!existing) return ctx.json({ error: "not_found" }, 404);
      if (existing.link.sellerId !== ctx.get("seller").id) {
        log.warn({ event: "cashout.request.rejected", linkId }, "cash-out rejected: not the link's seller");
        // 404, not 403: telling a stranger "this exists but is not yours" confirms
        // the id and leaks the link's existence (issue #41).
        return ctx.json({ error: "not_found" }, 404);
      }
      const { job, initiation } = await c.service.triggerCashOut(linkId, parsed.data, { logger: log, requestId: ctx.get("requestId") });
      log.info({ event: "cashout.request.ok", linkId, jobId: job.jobId }, "cash-out request succeeded");
      const interactiveUrl = initiation.kind === "interactive" ? initiation.url : undefined;
      // The anchor's deposit instructions for the seller's own wallet to sign
      // and send. Quay cannot send it; the withdrawal waits until they do.
      const transfer = initiation.kind === "transfer" ? initiation.transfer : undefined;
      return ctx.json({ job, interactiveUrl, transfer });
    } catch (err) {
      if (err instanceof OffRampDisabledError) {
        log.warn({ event: "cashout.request.disabled", linkId }, "cash-out requested but off-ramp is disabled");
        return ctx.json(OFFRAMP_DISABLED_BODY, 501);
      }
      if (err instanceof HttpError) {
        log.warn({ event: "cashout.request.error", linkId, error: err.message }, "cash-out request failed");
        // `extra` carries availableTypes on unknown_withdraw_type (issue 5.24).
        return ctx.json({ error: err.message, ...err.extra }, err.status as 400 | 403 | 404 | 409 | 422 | 502);
      }
      throw err;
    }
  });

  // Non-custodial transfer instructions for cash-out (e.g. SEP-24 pending_user_transfer_start).
  // Scoped to offramp:initiate and seller ownership, returning { transfer } or 404.
  app.get("/:id/cash-out/transfer", auth, requireScope("offramp:initiate"), async (ctx) => {
    const log = getLogger(ctx);
    const linkId = ctx.req.param("id");
    const existing = await c.service.getLink(linkId);
    if (!existing) return ctx.json({ error: "not_found" }, 404);
    if (existing.link.sellerId !== ctx.get("seller").id) {
      log.warn({ event: "cashout.transfer.rejected", linkId }, "cash-out transfer rejected: not the link's seller");
      return ctx.json({ error: "not_found" }, 404);
    }
    try {
      const transfer = await c.service.getCashOutTransfer(linkId, { logger: log });
      if (!transfer) {
        return ctx.json({ error: "not_found" }, 404);
      }
      return ctx.json({ transfer });
    } catch (err) {
      // 409 when the link is not offramp_pending; 403 anchor_auth_required when
      // the seller has no live anchor session.
      if (err instanceof HttpError) return ctx.json({ error: err.message, ...err.extra }, err.status as 403 | 404 | 409);
      throw err;
    }
  });

  // The seller reports the hash of the on-chain transfer they sent to the
  // anchor (issue 4.32). A claim to be verified on Horizon by the reconciliation
  // report, never proof. Same auth, scope and 404-on-foreign-link as cash-out.
  app.post("/:id/cash-out/transfer-sent", strictRateLimit, auth, requireScope("offramp:initiate"), async (ctx) => {
    const log = getLogger(ctx);
    const linkId = ctx.req.param("id");
    const parsed = transferSentSchema.safeParse(await safeJson(ctx));
    if (!parsed.success) return ctx.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    try {
      const existing = await c.service.getLink(linkId);
      if (!existing || existing.link.sellerId !== ctx.get("seller").id) {
        return ctx.json({ error: "not_found" }, 404);
      }
      const result = await c.service.recordTransferSent(linkId, parsed.data.hash);
      log.info({ event: "cashout.transfer_sent.recorded", linkId, jobId: result.jobId }, "seller transfer hash recorded");
      return ctx.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof HttpError) {
        return ctx.json({ error: err.message, ...(err.extra ?? {}) }, err.status as 404 | 409);
      }
      throw err;
    }
  });

  // Link detail with webhook deliveries (for the seller's timeline page).
  // Gated and ownership-checked: unlike GET /:id this is the seller's
  // reconciliation view and carries webhook delivery history.
  app.get("/:id/detail", auth, requireScope("links:read"), async (ctx) => {
    const result = await c.service.getLink(ctx.req.param("id"));
    if (!result) return ctx.json({ error: "not_found" }, 404);
    if (result.link.sellerId !== ctx.get("seller").id) {
      // 404, not 403: telling a stranger "this exists but is not yours" confirms
      // the id and leaks the link's existence (issue #41).
      return ctx.json({ error: "not_found" }, 404);
    }
    const deliveries = await c.webhooks.listDeliveriesByLinkId(result.link.id);
    const offrampPoll = await c.service.getOfframpPollStatus(result.link);
    // Raw upstream status for the seller's interactive step (issue 5.20):
    // SEP-24 `incomplete` reads as "waiting on you" in the UI, while the
    // mapped offrampStatus stays `pending`.
    const offrampExternalStatus = await c.service.getOffRampExternalStatus(result.link);
    const refundData = await (async () => {
      if (!env.refundsEnabled || !result.link.paidAmount) return {};
      const [payments, refunds] = await Promise.all([
        c.links.listPaymentsForLink(result.link.id),
        c.service.listLinkRefunds(result.link.id),
      ]);
      return {
        payments: payments.map(toRefundPaymentView),
        refundSummary: linkRefundSummary(payments, refunds),
      };
    })();
    return ctx.json({
      link: result.link,
      request: result.request,
      deliveries,
      offrampExternalStatus,
      offrampPoll,
      ...refundData,
    });
  });

  // Every refund route mounts this first (issue 8.29): 501 while
  // REFUNDS_ENABLED is off, before asking who is calling.
  const refundsFlag = refundsGate(env.refundsEnabled);

  // The payments a refund is made against (issue 4.58 / 5.44). Seller-only and
  // gated exactly like the refund preflight: a refund names one of these rows.
  app.get("/:id/payments", refundsFlag, auth, requireScope("refunds:initiate"), async (ctx) => {
    const linkId = ctx.req.param("id");
    const existing = await c.service.getLink(linkId);
    if (!existing) return ctx.json({ error: "not_found" }, 404);
    if (existing.link.sellerId !== ctx.get("seller").id) {
      // 404, not 403: confirming the id would leak another seller's link.
      return ctx.json({ error: "not_found" }, 404);
    }
    const payments = await c.links.listPaymentsForLink(linkId);
    return ctx.json({ payments: payments.map(toRefundPaymentView) });
  });

  // Refund status for the seller's sheet and confirmation poll (issue 5.45).
  app.get("/:id/refunds", refundsFlag, auth, requireScope("refunds:initiate"), async (ctx) => {
    const linkId = ctx.req.param("id");
    const existing = await c.service.getLink(linkId);
    if (!existing) return ctx.json({ error: "not_found" }, 404);
    if (existing.link.sellerId !== ctx.get("seller").id) {
      return ctx.json({ error: "not_found" }, 404);
    }
    const [payments, refunds] = await Promise.all([
      c.links.listPaymentsForLink(linkId),
      c.service.listLinkRefunds(linkId),
    ]);
    return ctx.json({ refunds, summary: linkRefundSummary(payments, refunds) });
  });


  // Refund destination preflight (issue 4.63 / #534). Seller-only, same
  // ownership rule as cash-out: 404, not 403, when the link is missing or
  // belongs to someone else (issue #41).
  app.get("/:id/refunds/preflight", refundsFlag, auth, requireScope("refunds:initiate"), async (ctx) => {
    const linkId = ctx.req.param("id");
    const payment = ctx.req.query("payment");
    const amount = ctx.req.query("amount");
    if (!payment || !amount) {
      return ctx.json({ error: "invalid_query", message: "payment and amount are required" }, 400);
    }
    try {
      const existing = await c.service.getLink(linkId);
      if (!existing) return ctx.json({ error: "not_found" }, 404);
      if (existing.link.sellerId !== ctx.get("seller").id) {
        // 404, not 403: telling a stranger "this exists but is not yours" confirms
        // the id and leaks the link's existence (issue #41).
        return ctx.json({ error: "not_found" }, 404);
      }
      const result = await c.service.refundPreflight(linkId, payment, amount);
      if (!result.ok) {
        return ctx.json(
          { error: "refund_destination_cannot_receive", reason: result.reason, message: result.message },
          422,
        );
      }
      return ctx.json({ ok: true, destination: result.destination, memoRequired: result.memoRequired });
    } catch (err) {
      if (err instanceof HttpError) {
        return ctx.json({ error: err.message, ...(err.extra ?? {}) }, err.status as 400 | 404);
      }
      throw err;
    }
  });

  // Prepare a refund (issue 4.59 / #535): the unsigned transaction for the
  // seller's wallet to sign. Same gate, scope and ownership rule as the
  // preflight above; idempotent, so a retried request with the same
  // Idempotency-Key gets the same refund back and reserves nothing twice.
  app.post(
    "/:id/refunds",
    refundsFlag,
    strictRateLimit,
    auth,
    requireScope("refunds:initiate"),
    idempotent,
    async (ctx) => {
      const linkId = ctx.req.param("id");
      const parsed = prepareRefundSchema.safeParse(await safeJson(ctx));
      if (!parsed.success) return ctx.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
      try {
        const existing = await c.service.getLink(linkId);
        if (!existing) return ctx.json({ error: "not_found" }, 404);
        if (existing.link.sellerId !== ctx.get("seller").id) {
          // 404, not 403: see the preflight route (issue #41).
          return ctx.json({ error: "not_found" }, 404);
        }
        return ctx.json(await c.service.prepareRefund(linkId, parsed.data), 201);
      } catch (err) {
        if (err instanceof HttpError) {
          return ctx.json({ error: err.message, ...(err.extra ?? {}) }, err.status as 400 | 404 | 409 | 422 | 501);
        }
        throw err;
      }
    },
  );

  // Relay the refund transaction the seller signed in their own wallet (issue
  // 4.60). The service proves the envelope is exactly the transaction 4.59
  // prepared before Horizon sees it. 202 means Horizon gave no definite answer:
  // the refund stays `submitted` and the ledger decides.
  app.post(
    "/:id/refunds/:refundId/submit",
    refundsFlag,
    strictRateLimit,
    auth,
    requireScope("refunds:initiate"),
    async (ctx) => {
      const parsed = submitRefundSchema.safeParse(await safeJson(ctx));
      if (!parsed.success) return ctx.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
      const linkId = ctx.req.param("id");
      try {
        // Ownership first: a link id alone must not let one seller submit a
        // refund against another seller's link (issue #41).
        const existing = await c.service.getLink(linkId);
        if (!existing) return ctx.json({ error: "not_found" }, 404);
        if (existing.link.sellerId !== ctx.get("seller").id) {
          return ctx.json({ error: "not_found" }, 404);
        }
        const result = await c.service.submitRefund(linkId, ctx.req.param("refundId"), parsed.data.signedXdr, {
          logger: getLogger(ctx),
        });
        return ctx.json(result, result.outcome === "unknown" ? 202 : 200);
      } catch (err) {
        if (err instanceof HttpError) {
          return ctx.json({ error: err.message, ...(err.extra ?? {}) }, err.status as 400 | 404 | 409 | 501);
        }
        throw err;
      }
    },
  );

  // Seller voids a link they created by mistake. Idempotent: cancelling an
  // already-`cancelled` link is a successful no-op. Any state from which
  // `cancelled` is not reachable is rejected with 409 (the on-chain payment
  // must NOT be reversed client-side; the seller refunds out of band via the
  // off-ramp / from their own wallet). No request body.
  app.post("/:id/cancel", auth, requireScope("links:write"), async (ctx) => {
    try {
      // Ownership check mirrors cash-out: a link id alone must not let one
      // seller void another seller's link.
      const existing = await c.service.getLink(ctx.req.param("id"));
      if (!existing) return ctx.json({ error: "not_found" }, 404);
      if (existing.link.sellerId !== ctx.get("seller").id) {
        // 404, not 403: telling a stranger "this exists but is not yours" confirms
        // the id and leaks the link's existence (issue #41).
        return ctx.json({ error: "not_found" }, 404);
      }
      const link = await c.service.cancelLink(ctx.req.param("id"));
      return ctx.json({ link });
    } catch (err) {
      if (err instanceof HttpError) return ctx.json({ error: err.message }, err.status as 403 | 404 | 409);
      throw err;
    }
  });

  return app;
}

/**
 * The buyer-visible projection of a payment link.
 *
 * Whitelist, deliberately — a field is exposed to an unauthenticated holder of
 * the link id only if the checkout page or the embeddable widget actually
 * renders it. Everything about the seller's off-ramp economics stays behind the
 * gated seller routes.
 */
export function toCheckoutView(link: PaymentLink) {
  return {
    id: link.id,
    reference: link.reference,
    destination: link.destination,
    muxedId: link.muxedId,
    title: link.title,
    amount: link.amount,
    asset: link.asset,
    status: link.status,
    txHash: link.txHash,
    paidAmount: link.paidAmount,
    expiresAt: link.expiresAt,
    isDemo: link.isDemo,
    createdAt: link.createdAt,
    updatedAt: link.updatedAt,
  };
}

/**
 * Header of `GET /links/export/csv`. New columns go last, so existing consumers that read the
 * earlier columns by position keep working.
 *
 * `offramp_status` separates a cash-out that is waiting for the seller's on-chain transfer
 * (`awaiting_transfer`) from one the anchor is paying out (`pending`); `status` alone reads
 * `offramp_pending` for both.
 *
 * `paid_with` is what the buyer spent on each path payment (`24.1234567 XLM`, several joined
 * with `; `), empty when every payment was a plain payment (issue 4.66).
 */
export const LINKS_CSV_HEADER =
  "id,reference,title,amount,asset,status,payer,tx_hash,paid_amount,created_at,updated_at,offramp_status,paid_with\n";

export function linkToCsvRow(l: PaymentLink, paidWith: PaidWithEntry[] | null = null): string {
  return [
    l.id,
    l.reference,
    csvCell(l.title),
    l.amount,
    l.asset.code,
    l.status,
    l.payer ?? "",
    l.txHash ?? "",
    l.paidAmount ?? "",
    new Date(l.createdAt).toISOString(),
    new Date(l.updatedAt).toISOString(),
    l.offrampStatus ?? "",
    csvCell(paidWithLabel(paidWith)),
  ].join(",");
}

/**
 * Quote a CSV cell and neutralise spreadsheet formula injection.
 *
 * Excel, LibreOffice and Google Sheets evaluate any cell whose first character
 * is `=`, `+`, `-`, `@`, or a leading tab/CR as a formula — so a link titled
 * `=cmd|'/c calc'!A1` becomes executable content in the reconciliation export.
 * Prefixing with an apostrophe makes the spreadsheet treat it as literal text;
 * the apostrophe is not displayed. Quotes are still doubled per RFC 4180.
 */
export function csvCell(value: string): string {
  const escaped = value.replace(/"/g, '""');
  const needsGuard = /^[=+\-@\t\r]/.test(value);
  return `"${needsGuard ? `'${escaped}` : escaped}"`;
}

async function safeJson(ctx: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await ctx.req.json();
  } catch {
    return {};
  }
}
