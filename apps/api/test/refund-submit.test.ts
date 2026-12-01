import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Account,
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Memo,
  MuxedAccount,
  Networks,
  Operation,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";
import {
  refundableAmount,
  type RailPort,
  type RefundRepository,
  type Seller,
  type SellerRepository,
} from "@checkout/core";
import { HttpError, LinkService, REFUND_TX_TIMEOUT_S, type PrepareRefundInput } from "../src/services/link-service";
import { bootstrap, createDb } from "../src/db/client";
import { DrizzleRefundRepository } from "../src/repos/index";
import {
  AlwaysAcceptedKyc,
  FakeLinkRepository,
  FakeOffRampStateRepository,
  FakeTelemetryRepository,
  FakeWebhookRepository,
  ScriptedOffRamp,
  makeLink,
} from "./fakes";

// ---------------------------------------------------------------------------
//  POST /links/:id/refunds/:refundId/submit (issue 4.60).
//
//  Every refund here is stored by the real prepareRefund through the real
//  DrizzleRefundRepository.claim, never seeded by hand: what submit compares
//  against has to be what prepare actually writes. Nothing reaches the network;
//  Horizon's submit call is mocked.
// ---------------------------------------------------------------------------

const SELLER = Keypair.random();
const BUYER = Keypair.random();
const ATTACKER = Keypair.random();
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC = new Asset("USDC", ISSUER);
const USDC_REF = { code: "USDC", issuer: ISSUER };
const PAY_TX = "a".repeat(64);
const PAYMENT = `${PAY_TX}:1001`;
const SEQUENCE = "4242";
const NOW = Date.now();

const stellar = {
  network: "testnet" as const,
  horizonUrl: "https://horizon-testnet.stellar.org",
  networkPassphrase: Networks.TESTNET,
  usdcIssuer: ISSUER,
};

const seller: Seller = {
  id: "sel_1",
  name: "S",
  wallet: SELLER.publicKey(),
  profileKind: "individual",
  payoutFields: null,
  createdAt: 0,
};
const sellers: SellerRepository = {
  async findById() { return seller; },
  async findByWallet() { return seller; },
  async createIfAbsent() { return seller; },
  async savePayoutFields() {},
  async saveProfileKind() {},
};
const rail: RailPort = {
  buildRequest: () => { throw new Error("unused"); },
  isValidDestination: () => true,
  async assertCanReceive() {},
};

let refunds: DrizzleRefundRepository;
let service: LinkService;
let relayed: Transaction[];
let submit: ReturnType<typeof vi.spyOn>;

async function setup(opts: { payerMuxed?: string; wrap?: (repo: DrizzleRefundRepository) => RefundRepository } = {}) {
  const { db, client } = createDb(":memory:");
  await bootstrap(client);
  refunds = new DrizzleRefundRepository(db);
  const links = new FakeLinkRepository([
    makeLink({
      id: "lnk_1",
      reference: "pl_abcdefghijkl",
      sellerId: seller.id,
      status: "paid",
      destination: SELLER.publicKey(),
      amount: "10",
      asset: USDC_REF,
    }),
  ]);
  await links.recordPayment({
    linkId: "lnk_1",
    txHash: PAY_TX,
    operationId: "1001",
    payer: BUYER.publicKey(),
    payerMuxed: opts.payerMuxed ?? null,
    amount: "10",
    asset: USDC_REF,
    ledger: 1,
    createdAt: 1,
  });
  service = new LinkService({
    links,
    sellers,
    webhooks: new FakeWebhookRepository(),
    rail,
    refunds: opts.wrap ? opts.wrap(refunds) : refunds,
    offramp: new ScriptedOffRamp(),
    offrampState: new FakeOffRampStateRepository(),
    kyc: new AlwaysAcceptedKyc(),
    telemetry: new FakeTelemetryRepository(),
    stellar,
    correlation: "memo",
    loadRefundAccount: async () => ({ exists: true, dataAttr: {} }),
    loadAccountSequence: async () => SEQUENCE,
  });
}

beforeEach(async () => {
  relayed = [];
  submit = vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockImplementation(async (submitted) => {
    const tx = submitted as Transaction;
    relayed.push(tx);
    return { hash: tx.hash().toString("hex") } as never;
  });
  await setup();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Prepares through the service and signs what it returned, as the seller's wallet would. */
async function prepare(input: Partial<PrepareRefundInput> = {}, now = NOW) {
  const prepared = await service.prepareRefund("lnk_1", { payment: PAYMENT, amount: "10", ...input }, now);
  const tx = TransactionBuilder.fromXDR(prepared.xdr, Networks.TESTNET) as Transaction;
  const hash = tx.hash().toString("hex");
  tx.sign(SELLER);
  return { refundId: prepared.refundId, hash, signedXdr: tx.toXDR() };
}

const send = (refundId: string, xdr: string, now = NOW) => service.submitRefund("lnk_1", refundId, xdr, {}, now);

async function refusal(promise: Promise<unknown>): Promise<HttpError> {
  const err = await promise.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(HttpError);
  return err as HttpError;
}

type BuildOverrides = {
  source?: Keypair;
  ops?: Parameters<TransactionBuilder["addOperation"]>[0][];
  memo?: Memo;
  maxTime?: number;
};

/** A transaction like the prepared one, with one thing changed, signed. */
function tampered(over: BuildOverrides = {}): string {
  const signer = over.source ?? SELLER;
  const builder = new TransactionBuilder(new Account(signer.publicKey(), SEQUENCE), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: over.maxTime ?? Math.floor(NOW / 1000) + REFUND_TX_TIMEOUT_S },
  });
  for (const op of over.ops ?? [Operation.payment({ destination: BUYER.publicKey(), asset: USDC, amount: "10" })]) {
    builder.addOperation(op);
  }
  builder.addMemo(over.memo ?? Memo.text("refund pl_abcdefghijkl"));
  const tx = builder.build();
  tx.sign(signer);
  return tx.toXDR();
}

const pay = (over: Partial<Parameters<typeof Operation.payment>[0]> = {}) =>
  Operation.payment({ destination: BUYER.publicKey(), asset: USDC, amount: "10", ...over });

/** What the SDK throws when Horizon answers a submit with an error body. */
function horizonError(status: number, resultCodes?: { transaction: string; operations?: string[] }) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data: resultCodes ? { extras: { result_codes: resultCodes } } : {} },
  });
}

describe("round trip: prepare, sign, submit", () => {
  it("accepts exactly what prepare stored, sets submitted with the hash, and does not confirm", async () => {
    const { refundId, hash, signedXdr } = await prepare();

    const result = await send(refundId, signedXdr);

    expect(result).toMatchObject({ txHash: hash, outcome: "submitted" });
    expect(relayed).toHaveLength(1);
    expect(await refunds.findById(refundId)).toMatchObject({ status: "submitted", txHash: hash, failureReason: null });
  });

  it.each([
    ["a muxed destination", { payerMuxed: new MuxedAccount(new Account(BUYER.publicKey(), "0"), "984123383").accountId() }, {}],
    ["a hash memo", {}, { memo: "AB".repeat(32), memoType: "hash" as const }],
    ["an id memo with leading zeros", {}, { memo: "007", memoType: "id" as const }],
    ["a text memo", {}, { memo: "deposit 7781" }],
  ])("round-trips %s", async (_name, over, input) => {
    await setup(over);
    const { refundId, hash, signedXdr } = await prepare(input);

    await expect(send(refundId, signedXdr)).resolves.toMatchObject({ txHash: hash, outcome: "submitted" });
  });
});

describe("a rejected envelope leaves the refund prepared and reaches nothing", () => {
  it.each([
    ["another source account", () => tampered({ source: ATTACKER }), "source_mismatch"],
    ["two operations", () => tampered({ ops: [pay(), pay({ destination: ATTACKER.publicKey(), amount: "1000" })] }), "invalid_operations"],
    ["a non-payment operation", () => tampered({ ops: [Operation.changeTrust({ asset: USDC })] }), "invalid_operations"],
    ["a per-operation source", () => tampered({ ops: [pay({ source: ATTACKER.publicKey() })] }), "source_mismatch"],
    ["a changed destination", () => tampered({ ops: [pay({ destination: ATTACKER.publicKey() })] }), "transaction_mismatch"],
    ["a native asset", () => tampered({ ops: [pay({ asset: Asset.native() })] }), "transaction_mismatch"],
    ["the right code under another issuer", () => tampered({ ops: [pay({ asset: new Asset("USDC", ATTACKER.publicKey()) })] }), "transaction_mismatch"],
    ["a changed amount", () => tampered({ ops: [pay({ amount: "9.9999999" })] }), "transaction_mismatch"],
    ["a changed memo", () => tampered({ memo: Memo.text("someone else's") }), "transaction_mismatch"],
    ["a different hash with every field equal", () => tampered({ maxTime: Math.floor(NOW / 1000) + 301 }), "transaction_mismatch"],
    ["garbage", () => "not-base64-xdr", "malformed_xdr"],
  ])("%s -> %#", async (_name, build, code) => {
    const { refundId } = await prepare();

    const err = await refusal(send(refundId, build()));

    expect([err.status, err.message]).toEqual([400, code]);
    expect(relayed).toEqual([]);
    expect(await refunds.findById(refundId)).toMatchObject({ status: "prepared", txHash: null });
  });

  it("refuses a fee-bump envelope", async () => {
    const { refundId, signedXdr } = await prepare();
    const inner = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET) as Transaction;
    const bump = TransactionBuilder.buildFeeBumpTransaction(ATTACKER, "1000", inner, Networks.TESTNET);

    const err = await refusal(send(refundId, bump.toXDR()));

    expect([err.status, err.message]).toEqual([400, "fee_bump_not_supported"]);
    expect(relayed).toEqual([]);
  });

  it("404s an unknown refund and an unknown link", async () => {
    const { refundId, signedXdr } = await prepare();
    expect((await refusal(send("rfd_nope", signedXdr))).status).toBe(404);
    expect((await refusal(service.submitRefund("lnk_nope", refundId, signedXdr))).status).toBe(404);
    expect(relayed).toEqual([]);
  });

  it("answers refund_expired once the time bounds have passed, and releases the amount", async () => {
    const { refundId, signedXdr } = await prepare();
    const later = NOW + REFUND_TX_TIMEOUT_S * 1000;

    for (let i = 0; i < 2; i++) {
      const err = await refusal(send(refundId, signedXdr, later));
      expect([err.status, err.message]).toEqual([409, "refund_expired"]);
    }
    expect(relayed).toEqual([]);
    expect(await refunds.findById(refundId)).toMatchObject({ status: "failed", failureReason: "expired_unsigned" });
  });
});

describe("what Horizon answers", () => {
  it("fails the refund only on a definite rejection with result codes, freeing the amount", async () => {
    const { refundId, signedXdr } = await prepare();
    submit.mockRejectedValueOnce(horizonError(400, { transaction: "tx_failed", operations: ["op_underfunded"] }));

    const err = await refusal(send(refundId, signedXdr));

    expect([err.status, err.message]).toEqual([409, "payment_rejected"]);
    expect(err.extra).toEqual({
      reason: "insufficient_balance",
      resultCodes: { transaction: "tx_failed", operations: ["op_underfunded"] },
    });
    expect(await refunds.findById(refundId)).toMatchObject({ status: "failed", failureReason: "insufficient_balance" });
    expect(refundableAmount("10", await refunds.listByPayment(PAY_TX, "1001"))).toBe("10");
  });

  it.each([
    ["a 504 timeout", horizonError(504)],
    ["a 503", horizonError(503)],
    ["a 500", horizonError(500)],
    ["a 429", horizonError(429)],
    ["a client timeout", Object.assign(new Error("timeout of 60000ms exceeded"), { code: "ECONNABORTED" })],
    ["a dropped connection", new TypeError("fetch failed")],
    ["a 400 with no result codes", horizonError(400)],
    // The sequence may have been used by this very transaction.
    ["tx_bad_seq", horizonError(400, { transaction: "tx_bad_seq" })],
    ["tx_internal_error", horizonError(400, { transaction: "tx_internal_error" })],
  ])("leaves the refund submitted, and its amount reserved, after %s", async (_name, error) => {
    const { refundId, hash, signedXdr } = await prepare();
    submit.mockRejectedValueOnce(error);

    const result = await send(refundId, signedXdr);

    expect(result).toMatchObject({ txHash: hash, outcome: "unknown" });
    expect(await refunds.findById(refundId)).toMatchObject({ status: "submitted", txHash: hash, failureReason: null });
    const second = await refusal(service.prepareRefund("lnk_1", { payment: PAYMENT, amount: "1" }, NOW));
    expect(second.message).toBe("refund_exceeds_refundable");
  });
});

describe("database failures", () => {
  /** The real repository, refusing every write after the nth. */
  function failingAfter(allowed: number) {
    return (repo: DrizzleRefundRepository): RefundRepository => {
      let writes = 0;
      const guard = () => {
        if (++writes > allowed) throw new Error("database is gone");
      };
      return Object.assign(Object.create(repo) as DrizzleRefundRepository, {
        transition: async (...args: Parameters<RefundRepository["transition"]>) => {
          guard();
          return repo.transition(...args);
        },
        update: async (...args: Parameters<RefundRepository["update"]>) => {
          guard();
          return repo.update(...args);
        },
      });
    };
  }

  it("sends nothing when the submitted state cannot be written first", async () => {
    await setup({ wrap: failingAfter(0) });
    const { refundId, signedXdr } = await prepare();

    await expect(send(refundId, signedXdr)).rejects.toThrow("database is gone");

    expect(relayed).toEqual([]);
    expect((await refunds.findById(refundId))?.status).toBe("prepared");
  });

  it("keeps a refund Horizon accepted as submitted when no later write is possible", async () => {
    await setup({ wrap: failingAfter(1) });
    const { refundId, hash, signedXdr } = await prepare();

    await expect(send(refundId, signedXdr)).resolves.toMatchObject({ txHash: hash, outcome: "submitted" });

    expect(await refunds.findById(refundId)).toMatchObject({ status: "submitted", txHash: hash });
  });

  it("still reports the rejection, and keeps the amount reserved, when failing the row fails", async () => {
    await setup({ wrap: failingAfter(1) });
    const { refundId, signedXdr } = await prepare();
    submit.mockRejectedValueOnce(horizonError(400, { transaction: "tx_failed", operations: ["op_no_trust"] }));

    const err = await refusal(send(refundId, signedXdr));

    expect(err.message).toBe("payment_rejected");
    expect((await refunds.findById(refundId))?.status).toBe("submitted");
  });
});

describe("repeated and concurrent submits", () => {
  it("returns the stored hash for the same signed XDR, broadcasting once", async () => {
    const { refundId, hash, signedXdr } = await prepare();
    await send(refundId, signedXdr);

    await expect(send(refundId, signedXdr)).resolves.toMatchObject({ txHash: hash, outcome: "replayed" });
    expect(relayed).toHaveLength(1);
  });

  it("broadcasts once for two concurrent submits, and the loser cannot overwrite the winner", async () => {
    const { refundId, hash, signedXdr } = await prepare();
    // Whatever a second broadcast would have answered must never be asked.
    submit.mockImplementationOnce(async (tx: unknown) => {
      relayed.push(tx as Transaction);
      return {} as never;
    });
    submit.mockRejectedValue(horizonError(400, { transaction: "tx_failed" }));

    const results = await Promise.all([send(refundId, signedXdr), send(refundId, signedXdr)]);

    expect(results.map((r) => r.outcome).sort()).toEqual(["replayed", "submitted"]);
    expect(relayed).toHaveLength(1);
    expect(await refunds.findById(refundId)).toMatchObject({ status: "submitted", txHash: hash });
  });

  it("refuses a different envelope for an already-submitted refund", async () => {
    const { refundId, signedXdr } = await prepare();
    await send(refundId, signedXdr);

    const err = await refusal(send(refundId, tampered({ maxTime: Math.floor(NOW / 1000) + 301 })));

    expect([err.status, err.message]).toEqual([409, "refund_not_prepared"]);
    expect(relayed).toHaveLength(1);
  });
});
