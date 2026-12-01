import { afterEach, describe, expect, it, vi } from "vitest";
import { Horizon, Keypair, Networks, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import type { Refund, Seller, SellerRepository } from "@checkout/core";
import type { HorizonPayment, HorizonTransaction, RefundHorizonLookup } from "@checkout/stellar";
import { LinkService, REFUND_TX_TIMEOUT_S } from "../src/services/link-service";
import {
  AlwaysAcceptedKyc,
  FakeLinkRepository,
  FakeOffRampStateRepository,
  FakeRefundRepository,
  FakeTelemetryRepository,
  FakeWebhookRepository,
  ScriptedOffRamp,
  makeLink,
} from "./fakes";

// link.refunded and refund.failed (issue 4.61), fired by the 2.15 confirmation
// poller and the 4.60 submit, on the stored status transition.

const SELLER = Keypair.random().publicKey();
const BUYER = Keypair.random().publicKey();
const USDC = { code: "USDC", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" };
const PAY_TX = "a".repeat(64);
const REFUND_TX = "b".repeat(64);
const seller: Seller = { id: "sel_1", name: "S", wallet: SELLER, profileKind: "individual", payoutFields: null, createdAt: 0 };
const sellers: SellerRepository = {
  async findById() { return seller; },
  async findByWallet() { return seller; },
  async createIfAbsent() { return seller; },
  async savePayoutFields() {},
  async saveProfileKind() {},
};

const SUCCESS: HorizonTransaction = { successful: true, memoType: "text", memo: "refund pl_ref", resultCode: null };
const paid = (amount = "4.0000000"): HorizonPayment => ({ from: SELLER, to: BUYER, amount, asset: USDC });

function horizon(tx: HorizonTransaction | null, payments: HorizonPayment[] = [paid()]): RefundHorizonLookup {
  return {
    getTransaction: async () => tx,
    getPayments: async () => payments,
    latestLedgerClosedAt: async () => Number.MAX_SAFE_INTEGER,
  };
}

function row(over: Partial<Refund> = {}): Refund {
  return {
    id: "rfd_1",
    linkId: "lnk_1",
    sellerId: seller.id,
    paymentTxHash: PAY_TX,
    paymentOperationId: "1001",
    destination: BUYER,
    destinationMuxedId: null,
    memo: "refund pl_ref",
    memoType: "text",
    amount: "4",
    asset: USDC,
    status: "submitted",
    unsignedTxHash: REFUND_TX,
    txHash: REFUND_TX,
    failureReason: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  };
}

async function setup(lookup: RefundHorizonLookup = horizon(SUCCESS)) {
  const links = new FakeLinkRepository([
    makeLink({
      id: "lnk_1",
      reference: "pl_ref",
      sellerId: seller.id,
      status: "paid",
      destination: SELLER,
      amount: "10",
      paidAmount: "10",
      txHash: PAY_TX,
      asset: USDC,
    }),
  ]);
  await links.recordPayment({ linkId: "lnk_1", txHash: PAY_TX, operationId: "1001", payer: BUYER, amount: "10", asset: USDC, ledger: 1, createdAt: 1 });
  const webhooks = new FakeWebhookRepository();
  await webhooks.create({ sellerId: seller.id, url: "https://example.com/hook", secret: "s".repeat(32) });
  const refunds = new FakeRefundRepository();
  /** A second call is a restarted process: new service, same stored rows. */
  const makeService = () =>
    new LinkService({
      links,
      sellers,
      webhooks,
      rail: { buildRequest: () => { throw new Error("unused"); }, isValidDestination: () => true, async assertCanReceive() {} },
      refunds,
      horizon: lookup,
      offramp: new ScriptedOffRamp(),
      offrampState: new FakeOffRampStateRepository(),
      kyc: new AlwaysAcceptedKyc(),
      telemetry: new FakeTelemetryRepository(),
      stellar: { network: "testnet", horizonUrl: "https://horizon-testnet.stellar.org", networkPassphrase: Networks.TESTNET, usdcIssuer: USDC.issuer },
      correlation: "memo",
      loadRefundAccount: async () => ({ exists: true, dataAttr: {} }),
      loadAccountSequence: async () => "1",
    });
  const events = () => webhooks.queue.map((q) => JSON.parse(q.payload) as { event: string; data: Record<string, unknown> });
  return { service: makeService(), makeService, refunds, events };
}

afterEach(() => vi.restoreAllMocks());

describe("link.refunded", () => {
  it("fires once with the documented fields, the base txHash staying the payment's", async () => {
    const { service, makeService, refunds, events } = await setup();
    await refunds.create(row());

    await Promise.all([service.pollRefunds(), service.pollRefunds(), makeService().pollRefunds()]);
    await makeService().pollRefunds();

    expect(events()).toHaveLength(1);
    expect(events()[0]!.event).toBe("link.refunded");
    expect(events()[0]!.data).toMatchObject({
      linkId: "lnk_1",
      txHash: PAY_TX,
      refundId: "rfd_1",
      refundAmount: "4",
      refundTxHash: REFUND_TX,
      refundDestination: BUYER,
      paymentTxHash: PAY_TX,
      refundedTotal: "4",
      fullyRefunded: false,
    });
  });

  it("says fullyRefunded once the confirmed refunds cover every payment", async () => {
    const { service, refunds, events } = await setup(horizon(SUCCESS, [paid("10.0000000")]));
    await refunds.create(row({ amount: "10" }));

    await service.pollRefunds();

    expect(events()[0]!.data).toMatchObject({ refundedTotal: "10", fullyRefunded: true });
  });
});

describe("refund.failed", () => {
  it.each([
    ["the ledger rejected it", horizon({ ...SUCCESS, successful: false, resultCode: "op_underfunded" }), "op_underfunded", {}],
    ["it does not match", horizon(SUCCESS, [paid("3.0000000")]), "ledger_mismatch", {}],
    ["it never appeared", horizon(null), "not_found_on_ledger", { createdAt: 1, updatedAt: 1 }],
  ])("fires once when %s", async (_name, lookup, reason, over) => {
    const { service, makeService, refunds, events } = await setup(lookup);
    await refunds.create(row(over));

    await service.pollRefunds();
    await makeService().pollRefunds();

    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      event: "refund.failed",
      data: { txHash: PAY_TX, refundId: "rfd_1", refundAmount: "4", reason },
    });
  });

  async function prepareAndSubmit(service: LinkService, error: unknown) {
    const prepared = await service.prepareRefund("lnk_1", { payment: `${PAY_TX}:1001`, amount: "4" });
    const tx = TransactionBuilder.fromXDR(prepared.xdr, Networks.TESTNET) as Transaction;
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockRejectedValue(error);
    return service.submitRefund("lnk_1", prepared.refundId, tx.toXDR());
  }

  it("fires when Horizon definitely rejects a submit", async () => {
    const { service, events } = await setup();
    const rejected = Object.assign(new Error("400"), {
      response: { status: 400, data: { extras: { result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] } } } },
    });

    await expect(prepareAndSubmit(service, rejected)).rejects.toThrow("payment_rejected");

    expect(events()).toMatchObject([{ event: "refund.failed", data: { reason: "insufficient_balance", refundAmount: "4" } }]);
  });

  it("does not fire when Horizon gave no definite answer", async () => {
    const { service, events } = await setup();

    await expect(prepareAndSubmit(service, new TypeError("fetch failed"))).resolves.toMatchObject({ outcome: "unknown" });

    expect(events()).toEqual([]);
  });

  it("does not fire for an unsigned refund that expired, whoever notices", async () => {
    const { service, refunds, events } = await setup();
    const createdAt = Date.now() - (REFUND_TX_TIMEOUT_S + 1) * 1000;
    await refunds.create(row({ id: "rfd_read", status: "prepared", txHash: null, createdAt }));

    await service.expireUnsignedRefunds(PAY_TX, "1001");
    await refunds.create(row({ id: "rfd_poll", status: "prepared", txHash: null, unsignedTxHash: "c".repeat(64), createdAt }));
    await service.pollRefunds();

    expect((await refunds.findById("rfd_read"))?.status).toBe("failed");
    expect((await refunds.findById("rfd_poll"))?.status).toBe("failed");
    expect(events()).toEqual([]);
  });
});
