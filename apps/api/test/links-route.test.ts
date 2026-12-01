import { afterEach, describe, expect, it } from "vitest";
import {
  NOOP_LOGGER,
  OffRampDisabledError,
  type LinkPaymentRecord,
  type PaymentLink,
  type Refund,
  type Seller,
  type SellerRepository,
  type TokenRevocationRepository,
} from "@checkout/core";
import type { Container } from "../src/services/container";
import { SessionIssuer } from "../src/services/session";
import { env } from "../src/env";
import { linkRoutes } from "../src/routes/links";
import { HttpError } from "../src/services/link-service";

const owner: Seller = { id: "sel_owner", name: "Owner", wallet: "GOWNER", profileKind: "individual", payoutFields: null, createdAt: Date.now() };
const other: Seller = { id: "sel_other", name: "Other", wallet: "GOTHER", profileKind: "individual", payoutFields: null, createdAt: Date.now() };

const ownedLink: PaymentLink = {
  id: "lnk_1",
  reference: "ref_1",
  sellerId: owner.id,
  destination: owner.wallet,
  muxedId: null,
  title: "T-shirt",
  amount: "10",
  asset: { code: "USDC", issuer: "GISSUER" },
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
  expiresAt: null,
  isDemo: false,
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

function fakeContainer(): Container {
  const sellersById = new Map([[owner.id, owner], [other.id, other]]);
  const sellers: SellerRepository = {
    findById: async (id) => sellersById.get(id) ?? null,
    findByWallet: async () => null,
    createIfAbsent: async () => owner,
    savePayoutFields: async () => {},
    saveProfileKind: async () => {},
  };
  const revocations: TokenRevocationRepository = {
    revoke: async () => {},
    isRevoked: async () => false,
    sweepExpired: async () => {},
  };
  const session = new SessionIssuer("test-secret");

  return {
    service: {
      getLink: async (id: string) => (id === ownedLink.id ? { link: ownedLink, request: {} as any } : null),
      getOffRampExternalStatus: async () => "incomplete",
      getOfframpPollStatus: async () => null,
      createLink: async () => ({ link: ownedLink, request: {} as any }),
      listLinks: async () => [ownedLink],
      listLinkRefunds: async () => [],
      cancelLink: async () => ({ ...ownedLink, status: "cancelled" as const }),
      refundPreflight: async () => ({ ok: true as const, destination: "GBUYER", memoRequired: false }),
      prepareRefund: async () => PREPARED_REFUND,
      submitRefund: async (_linkId: string, _refundId: string) => ({
        refund: { id: "rfd_1", status: "submitted" } as any,
        txHash: "tx_refund",
      }),
      getCashOutTransfer: async (id: string) =>
        id === ownedLink.id
          ? {
              destination: "GANCHORACCOUNT123",
              amount: "10",
              asset: { code: "USDC", issuer: "GISSUER" },
              memo: "test-memo",
              memoType: "text",
            }
          : null,
    } as unknown as Container["service"],
    logger: NOOP_LOGGER,
    links: {
      listPaymentsForLink: async () => [],
    } as unknown as Container["links"],
    sellers: sellers as unknown as Container["sellers"],
    webhooks: { listDeliveriesByLinkId: async () => [] } as unknown as Container["webhooks"],
    config: { network: "testnet", horizonUrl: "https://horizon-testnet.stellar.org", sellerWallet: owner.wallet },
    auth: { session, sellers, revocations } as unknown as Container["auth"],
    apiKeys: {} as Container["apiKeys"],
    kyc: {} as Container["kyc"],
    kycConsents: {
      async list(sellerId: string) { return []; },
      async grant(consent: any) { return { ...consent, id: "cnc_1" }; },
      async active(sellerId: string, anchorDomain: string) { return null; },
      async revoke(sellerId: string, anchorDomain: string) { },
    } as unknown as Container["kycConsents"],
    anchorDomain: "testanchor.stellar.org",
    anchorAuth: null,
    db: {} as Container["db"],
    telemetry: { upsert: async () => {}, summary: async () => [], all: async () => [] } as unknown as Container["telemetry"],
    refunds: {} as Container["refunds"],
    horizonStatus: () => ({ degraded: false, usingFallback: false, consecutiveFailures: 0 }),
    metricsToken: "test-metrics-token",
    ready: async () => true,
    watcherLagSeconds: () => 0,
    circuitBreakerState: () => 0,
    getWatcherCircuitBreakerStatus: () => [],
    getWatcherMetrics: () => ({
      accountsWatched: 0,
      tickDurationMs: 0,
      perAccountLag: new Map(),
      circuitBreakersOpen: 0,
    }),
    start() {},
    stop() {},
  };
}

async function tokenFor(session: SessionIssuer, sellerId: string): Promise<string> {
  const { token } = await session.issue({ sub: "GSUB", sellerId });
  return token;
}

describe("GET /links/:id — public checkout read", () => {
  // Deliberately NOT gated: the buyer paying an invoice holds no seller session,
  // and the checkout page is server-rendered with no cookie at all. The link id
  // is the bearer capability here.
  it("returns the link (200) to an unauthenticated buyer", async () => {
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const res = await app.request(`/${ownedLink.id}`);
    expect(res.status).toBe(200);
  });

  it("returns the link (200) when the owning seller is authenticated", async () => {
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);

    const res = await app.request(`/${ownedLink.id}`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
  });

  it("still serves a link to a different authenticated seller — reads are public", async () => {
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, other.id);

    const res = await app.request(`/${ownedLink.id}`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
  });

  it("returns 404 for a nonexistent link", async () => {
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const res = await app.request(`/lnk_does_not_exist`);
    expect(res.status).toBe(404);
  });

  it("tells the checkout whether path payments are on (issue 8.30)", async () => {
    const app = linkRoutes(fakeContainer(), async (_c, next) => next());
    const res = await app.request(`/${ownedLink.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pay?: { pathPayments: boolean; maxSlippageBps: number } };
    // The API test env leaves PATH_PAYMENTS_* unset: off, 100 bps.
    expect(body.pay).toEqual({ pathPayments: false, maxSlippageBps: 100 });
  });
});

/** The routes read env.refundsEnabled when they are built (how the string is
 *  parsed is refunds-flag.test.ts's job), so set this before linkRoutes(). */
function setRefunds(on: boolean): void {
  (env as { refundsEnabled: boolean }).refundsEnabled = on;
}

const PREPARED_REFUND = {
  refundId: "rfd_1",
  xdr: "AAAA",
  networkPassphrase: "Test SDF Network ; September 2015",
  expiresAt: "2026-11-26T12:05:00.000Z",
};

describe("POST /links/:id/refunds (issue 4.59)", () => {
  afterEach(() => setRefunds(false));

  const path = `/${ownedLink.id}/refunds`;
  const body = { payment: `${"a".repeat(64)}:1001`, amount: "4.5" };
  const post = (extra: Record<string, string> = {}, payload: unknown = body) => ({
    method: "POST",
    headers: { "content-type": "application/json", ...extra },
    body: JSON.stringify(payload),
  });

  async function authed(container: Container, sellerId = owner.id) {
    return { authorization: `Bearer ${await tokenFor(container.auth.session, sellerId)}` };
  }

  function spyOnPrepare(container: Container, impl: Container["service"]["prepareRefund"] = async () => PREPARED_REFUND) {
    const calls: unknown[][] = [];
    (container.service as { prepareRefund: Container["service"]["prepareRefund"] }).prepareRefund = async (...args) => {
      calls.push(args);
      return impl(...args);
    };
    return calls;
  }

  it("returns 501 refunds_disabled while the flag is off, before asking who is calling", async () => {
    setRefunds(false);
    const container = fakeContainer();
    const calls = spyOnPrepare(container);
    const app = linkRoutes(container, async (_c, next) => next());
    const res = await app.request(path, post());
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "refunds_disabled" });
    expect(calls).toEqual([]);
  });

  it("returns 401 when the caller is unauthenticated", async () => {
    setRefunds(true);
    const app = linkRoutes(fakeContainer(), async (_c, next) => next());
    expect((await app.request(path, post())).status).toBe(401);
  });

  it("returns 404 for another seller's link and for an unknown link, and prepares nothing", async () => {
    setRefunds(true);
    const container = fakeContainer();
    const calls = spyOnPrepare(container);
    const app = linkRoutes(container, async (_c, next) => next());

    const stranger = await app.request(path, post(await authed(container, other.id)));
    expect(stranger.status).toBe(404);
    expect(await stranger.json()).toEqual({ error: "not_found" });
    const unknown = await app.request("/lnk_does_not_exist/refunds", post(await authed(container)));
    expect(unknown.status).toBe(404);
    expect(calls).toEqual([]);
  });

  it.each([
    [{ amount: "4.5" }, "no payment"],
    [{ payment: "abc:1" }, "no amount"],
    [{ payment: "abc:1", amount: "1", memoType: "note" }, "an unknown memo type"],
    [{ payment: "abc:1", amount: "1", destination: "GEVIL" }, "a destination chosen by the caller"],
  ] as [Record<string, string>, string][])("returns 400 invalid_body for %j (%s)", async (payload) => {
    setRefunds(true);
    const container = fakeContainer();
    const calls = spyOnPrepare(container);
    const app = linkRoutes(container, async (_c, next) => next());
    const res = await app.request(path, post(await authed(container), payload));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_body");
    expect(calls).toEqual([]);
  });

  it("returns 201 with what the service prepared, and passes it the link id and the body", async () => {
    setRefunds(true);
    const container = fakeContainer();
    const calls = spyOnPrepare(container);
    const app = linkRoutes(container, async (_c, next) => next());
    const payload = { ...body, memo: "deposit 7781", memoType: "text" };
    const res = await app.request(path, post(await authed(container), payload));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual(PREPARED_REFUND);
    expect(calls).toEqual([[ownedLink.id, payload]]);
  });

  it("passes on a refusal with its status and details", async () => {
    setRefunds(true);
    const container = fakeContainer();
    spyOnPrepare(container, async () => {
      throw new HttpError(409, "refund_exceeds_refundable", { refundable: "6" });
    });
    const app = linkRoutes(container, async (_c, next) => next());
    const res = await app.request(path, post(await authed(container)));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "refund_exceeds_refundable", refundable: "6" });
  });
});

describe("GET /links/:id/refunds/preflight", () => {
  afterEach(() => setRefunds(false));

  function appFor(container = fakeContainer()) {
    return { container, app: linkRoutes(container, async (_c, next) => next()) };
  }

  const query = `/${ownedLink.id}/refunds/preflight?payment=abc:1&amount=4.5`;

  it("returns 501 refunds_disabled while the flag is off", async () => {
    setRefunds(false);
    const { app } = appFor();
    const res = await app.request(query);
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "refunds_disabled" });
  });

  it("returns 401 when the caller is unauthenticated", async () => {
    setRefunds(true);
    const { app } = appFor();
    const res = await app.request(query);
    expect(res.status).toBe(401);
  });

  it("returns 404 for an unknown link", async () => {
    setRefunds(true);
    const { container, app } = appFor();
    const token = await tokenFor(container.auth.session, owner.id);
    const res = await app.request(`/lnk_does_not_exist/refunds/preflight?payment=abc:1&amount=1`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("returns 404 for another seller's link", async () => {
    setRefunds(true);
    const { container, app } = appFor();
    const token = await tokenFor(container.auth.session, other.id);
    const res = await app.request(query, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  function stubPreflight(container: ReturnType<typeof fakeContainer>, impl: Container["service"]["refundPreflight"]) {
    (container.service as { refundPreflight: Container["service"]["refundPreflight"] }).refundPreflight = impl;
  }

  it("returns the destination and the computed memo flag", async () => {
    setRefunds(true);
    const container = fakeContainer();
    stubPreflight(container, async () => ({ ok: true, destination: "GBUYER", memoRequired: true }));
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);
    const res = await app.request(query, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, destination: "GBUYER", memoRequired: true });
  });

  it("returns 422 refund_destination_cannot_receive when the buyer cannot receive", async () => {
    setRefunds(true);
    const container = fakeContainer();
    stubPreflight(container, async () => ({
      ok: false,
      reason: "no_trustline",
      message: "The buyer's account can't hold this asset. Ask them to add the required trustline or provide another address.",
    }));
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);
    const res = await app.request(query, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: "refund_destination_cannot_receive",
      reason: "no_trustline",
      message: "The buyer's account can't hold this asset. Ask them to add the required trustline or provide another address.",
    });
  });
});

describe("POST /links/:id/refunds/:refundId/submit", () => {
  afterEach(() => setRefunds(false));

  const path = `/${ownedLink.id}/refunds/rfd_1/submit`;

  function appFor(container = fakeContainer()) {
    return { container, app: linkRoutes(container, async (_c, next) => next()) };
  }

  it("returns 501 refunds_disabled while the flag is off", async () => {
    setRefunds(false);
    const res = await appFor().app.request(path, { method: "POST", body: JSON.stringify({ signedXdr: "x" }) });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "refunds_disabled" });
  });

  it("returns 401 when the caller is unauthenticated", async () => {
    setRefunds(true);
    const res = await appFor().app.request(path, { method: "POST", body: JSON.stringify({ signedXdr: "x" }) });
    expect(res.status).toBe(401);
  });

  it("returns 404 for another seller's link", async () => {
    setRefunds(true);
    const { container, app } = appFor();
    const token = await tokenFor(container.auth.session, other.id);
    const res = await app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ signedXdr: "x" }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("rejects a body without a signed XDR", async () => {
    setRefunds(true);
    const { container, app } = appFor();
    const token = await tokenFor(container.auth.session, owner.id);
    const res = await app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ signedXdr: "" }),
    });
    expect(res.status).toBe(400);
  });

  it("passes the signed XDR to the service and returns its hash", async () => {
    setRefunds(true);
    const { container, app } = appFor();
    const token = await tokenFor(container.auth.session, owner.id);
    const res = await app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ signedXdr: "signed-xdr" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ txHash: "tx_refund" });
  });

  it.each([
    ["unknown", 202],
    ["replayed", 200],
  ] as const)("answers an %s outcome with %i", async (outcome, status) => {
    setRefunds(true);
    const container = fakeContainer();
    (container.service as { submitRefund: unknown }).submitRefund = async () => ({ txHash: "tx_refund", outcome });
    const { app } = appFor(container);
    const token = await tokenFor(container.auth.session, owner.id);
    const res = await app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ signedXdr: "signed-xdr" }),
    });
    expect(res.status).toBe(status);
  });

  it("passes a refusal on as a code with its details", async () => {
    setRefunds(true);
    const container = fakeContainer();
    (container.service as { submitRefund: unknown }).submitRefund = async () => {
      throw new HttpError(409, "payment_rejected", { reason: "insufficient_balance" });
    };
    const { app } = appFor(container);
    const token = await tokenFor(container.auth.session, owner.id);
    const res = await app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ signedXdr: "signed-xdr" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "payment_rejected", reason: "insufficient_balance" });
  });
});

describe("POST /links/:id/cancel — ownership", () => {
  it("rejects with 401 when no token is provided", async () => {
    const app = linkRoutes(fakeContainer(), async (_c, next) => next());
    const res = await app.request(`/${ownedLink.id}/cancel`, { method: "POST" });
    expect(res.status).toBe(401);
  });

  // 404 rather than 403 since issue #41: a 403 would confirm the link exists.
  it("rejects with 404 when a different seller tries to cancel the link", async () => {
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, other.id);

    const res = await app.request(`/${ownedLink.id}/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("not_found");
  });

  it("cancels the link for its owner", async () => {
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);

    const res = await app.request(`/${ownedLink.id}/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
  });
});

const testPayment: LinkPaymentRecord = {
  linkId: ownedLink.id,
  txHash: "a".repeat(64),
  operationId: "12345",
  payer: "GBUYER",
  amount: "10",
  asset: ownedLink.asset,
  ledger: 42,
  createdAt: 1_700_000_000_000,
};

const testRefund: Refund = {
  id: "rfd_1",
  linkId: ownedLink.id,
  sellerId: owner.id,
  paymentTxHash: testPayment.txHash,
  paymentOperationId: testPayment.operationId,
  destination: "GBUYER",
  destinationMuxedId: null,
  memo: null,
  memoType: null,
  amount: "10",
  asset: ownedLink.asset,
  status: "confirmed",
  unsignedTxHash: null,
  txHash: "b".repeat(64),
  failureReason: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_001,
};

describe("refund read routes", () => {
  afterEach(() => setRefunds(false));

  it("GET /links attaches a refund summary to paid links", async () => {
    setRefunds(true);
    const container = fakeContainer();
    const paid = { ...ownedLink, status: "paid" as const, paidAmount: "10" };
    container.service.listLinks = async () => [paid];
    container.links.listPaymentsForLink = async () => [testPayment];
    container.service.listLinkRefunds = async () => [testRefund];
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);

    const res = await app.request("/", { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { links: Array<Record<string, unknown>> };
    expect(body.links[0]!.refundSummary).toEqual({
      refundedAmount: "10",
      pendingAmount: "0",
      fullyRefunded: true,
    });
  });

  it("GET /links/:id/payments returns the link's recorded payments", async () => {
    setRefunds(true);
    const container = fakeContainer();
    container.links.listPaymentsForLink = async () => [testPayment];
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);

    const res = await app.request(`/${ownedLink.id}/payments`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { payments: Array<Record<string, unknown>> };
    expect(body.payments).toEqual([
      {
        linkId: ownedLink.id,
        txHash: testPayment.txHash,
        operationId: "12345",
        payer: "GBUYER",
        amount: "10",
        asset: ownedLink.asset,
        ledger: 42,
        createdAt: testPayment.createdAt,
      },
    ]);
  });

  it("GET /links/:id/payments hides another seller's payments", async () => {
    setRefunds(true);
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, other.id);

    const res = await app.request(`/${ownedLink.id}/payments`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
  });

  it("GET /links/:id/payments is gated with the rest of refunds", async () => {
    setRefunds(false);
    const app = linkRoutes(fakeContainer(), async (_c, next) => next());
    const res = await app.request(`/${ownedLink.id}/payments`);
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "refunds_disabled" });
  });

  it("GET /links/:id/refunds returns the refunds and their summary", async () => {
    setRefunds(true);
    const container = fakeContainer();
    container.links.listPaymentsForLink = async () => [testPayment];
    container.service.listLinkRefunds = async () => [testRefund];
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);

    const res = await app.request(`/${ownedLink.id}/refunds`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { refunds: Refund[]; summary: Record<string, unknown> };
    expect(body.refunds).toEqual([testRefund]);
    expect(body.summary).toEqual({ refundedAmount: "10", pendingAmount: "0", fullyRefunded: true });
  });

  it("GET /links/:id/refunds is gated too", async () => {
    setRefunds(false);
    const app = linkRoutes(fakeContainer(), async (_c, next) => next());
    const res = await app.request(`/${ownedLink.id}/refunds`);
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "refunds_disabled" });
  });
});

describe("GET /links/:id/detail — seller reconciliation view", () => {
  it("includes the anchor-reported external status for the owner", async () => {
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);

    const res = await app.request(`/${ownedLink.id}/detail`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>).offrampExternalStatus).toBe("incomplete");
  });

  it("returns 404 when a different seller requests the detail view", async () => {
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, other.id);

    const res = await app.request(`/${ownedLink.id}/detail`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
  });
});

describe("POST /links/:id/submit — public wallet relay", () => {
  it("returns 400 for a malformed submit payload without invoking the service", async () => {
    const app = linkRoutes(fakeContainer(), async (_c, next) => next());
    const res = await app.request(`/${ownedLink.id}/submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signedXdr: 123 }),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("invalid_body");
  });

  it("returns 400 for invalid JSON", async () => {
    const app = linkRoutes(fakeContainer(), async (_c, next) => next());
    const res = await app.request(`/${ownedLink.id}/submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });

    expect(res.status).toBe(400);
  });
});

describe("cash-out routes — offramp_disabled (OFFRAMP=none)", () => {
  function appThatIsDisabled() {
    const container = fakeContainer();
    const service = container.service as unknown as Record<string, unknown>;
    const disabled = async () => {
      throw new OffRampDisabledError("disabled");
    };
    service.getOfframpRequirements = disabled;
    service.quoteCashOut = disabled;
    service.triggerCashOut = disabled;
    return { container, app: linkRoutes(container, async (_c, next) => next()) };
  }

  it.each([
    ["GET", "/offramp-requirements"],
    ["GET", "/cash-out/quote?targetCurrency=NGN"],
    ["POST", "/cash-out"],
  ])("%s %s answers 501 offramp_disabled, not a 502 anchor_error", async (method, path) => {
    const { container, app } = appThatIsDisabled();
    const token = await tokenFor(container.auth.session, owner.id);
    const res = await app.request(`/${ownedLink.id}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify({ targetCurrency: "NGN", payoutFields: {} }) } : {}),
    });
    expect(res.status).toBe(501);
    expect(await res.json()).toMatchObject({ error: "offramp_disabled" });
  });
});

describe("cash-out routes — offramp_rejected", () => {
  const rejection = () =>
    new HttpError(422, "offramp_rejected", {
      message: "above max",
      limits: { minAmount: 1, maxAmount: 10 },
      availableTypes: [],
    });

  function appThatRejects() {
    const container = fakeContainer();
    const service = container.service as unknown as Record<string, unknown>;
    service.quoteCashOut = async () => {
      throw rejection();
    };
    service.triggerCashOut = async () => {
      throw rejection();
    };
    return { container, app: linkRoutes(container, async (_c, next) => next()) };
  }

  it("GET /:id/cash-out/quote returns 422 with limits", async () => {
    const { container, app } = appThatRejects();
    const token = await tokenFor(container.auth.session, owner.id);
    const res = await app.request(`/${ownedLink.id}/cash-out/quote?targetCurrency=NGN`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "offramp_rejected", limits: { minAmount: 1, maxAmount: 10 } });
  });

  it("POST /:id/cash-out returns 422 with limits", async () => {
    const { container, app } = appThatRejects();
    const token = await tokenFor(container.auth.session, owner.id);
    const res = await app.request(`/${ownedLink.id}/cash-out`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ targetCurrency: "NGN", payoutFields: {} }),
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "offramp_rejected", limits: { maxAmount: 10 } });
  });

  it("GET /:id/cash-out/quote normalises lower-case targetCurrency to upper-case before calling quoteCashOut", async () => {
    const container = fakeContainer();
    let quotedCurrency: string | undefined;
    (container.service as unknown as Record<string, unknown>).quoteCashOut = async (
      _linkId: string,
      currency: string,
    ) => {
      quotedCurrency = currency;
      return { grossAmount: "100", feeAmount: "2", netAmount: "98", rate: "1650", expiresAt: 1750000000000 };
    };
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);
    const res = await app.request(`/${ownedLink.id}/cash-out/quote?targetCurrency=ngn`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(quotedCurrency).toBe("NGN");
  });

  it("GET /:id/cash-out/quote rejects malformed or missing targetCurrency without calling quoteCashOut", async () => {
    const container = fakeContainer();
    let quoteCalled = false;
    (container.service as unknown as Record<string, unknown>).quoteCashOut = async () => {
      quoteCalled = true;
      return {};
    };
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);

    // Empty targetCurrency
    const emptyRes = await app.request(`/${ownedLink.id}/cash-out/quote?targetCurrency=`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(emptyRes.status).toBe(400);
    expect(await emptyRes.json()).toMatchObject({ error: "invalid_query", message: "targetCurrency is required" });
    expect(quoteCalled).toBe(false);

    // Too short (2 letters)
    const shortRes = await app.request(`/${ownedLink.id}/cash-out/quote?targetCurrency=NG`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(shortRes.status).toBe(400);
    expect(await shortRes.json()).toMatchObject({ error: "invalid_query", issues: expect.any(Array) });
    expect(quoteCalled).toBe(false);

    // Too long (4 letters)
    const longRes = await app.request(`/${ownedLink.id}/cash-out/quote?targetCurrency=NGNN`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(longRes.status).toBe(400);
    expect(await longRes.json()).toMatchObject({ error: "invalid_query", issues: expect.any(Array) });
    expect(quoteCalled).toBe(false);

    // Non-alphabetical
    const nonAlphaRes = await app.request(`/${ownedLink.id}/cash-out/quote?targetCurrency=123`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(nonAlphaRes.status).toBe(400);
    expect(await nonAlphaRes.json()).toMatchObject({ error: "invalid_query", issues: expect.any(Array) });
    expect(quoteCalled).toBe(false);
  });
});

describe("GET /links/:id/cash-out/transfer — non-custodial transfer instructions", () => {
  it("rejects with 401 when no token is provided", async () => {
    const app = linkRoutes(fakeContainer(), async (_c, next) => next());
    const res = await app.request(`/${ownedLink.id}/cash-out/transfer`);
    expect(res.status).toBe(401);
  });

  it("returns 404 when requested by a different seller (IDOR protection)", async () => {
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, other.id);

    const res = await app.request(`/${ownedLink.id}/cash-out/transfer`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("not_found");
  });

  it("returns 404 when link does not exist", async () => {
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);

    const res = await app.request(`/lnk_does_not_exist/cash-out/transfer`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
  });

  it("returns transfer instructions (200) for the owning seller", async () => {
    const container = fakeContainer();
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);

    const res = await app.request(`/${ownedLink.id}/cash-out/transfer`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { transfer: { destination: string; amount: string; memo: string } };
    expect(body.transfer).toBeDefined();
    expect(body.transfer.destination).toBe("GANCHORACCOUNT123");
    expect(body.transfer.amount).toBe("10");
    expect(body.transfer.memo).toBe("test-memo");
  });

  it.each([
    [409, "Link must be offramp_pending to fetch transfer instructions"],
    [403, "anchor_auth_required"],
  ])("passes the service's %i through (not offramp_pending / no anchor session)", async (status, message) => {
    const container = fakeContainer();
    (container.service as unknown as Record<string, unknown>).getCashOutTransfer = async () => {
      throw new HttpError(status, message);
    };
    const app = linkRoutes(container, async (_c, next) => next());
    const token = await tokenFor(container.auth.session, owner.id);

    const res = await app.request(`/${ownedLink.id}/cash-out/transfer`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(status);
    expect(((await res.json()) as Record<string, unknown>).error).toBe(message);
  });
});
