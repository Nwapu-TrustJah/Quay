import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NOOP_LOGGER, type Logger, type Refund } from "@checkout/core";
import {
  createHorizonLookup,
  type HorizonLookup,
  type HorizonPayment,
  type HorizonTransaction,
  type StellarConfig,
} from "@checkout/stellar";
import { DisabledOffRamp } from "@checkout/offramp";
import { LinkService, refundMemoMatches, refundPaysDestination } from "../src/services/link-service";
import { startRefundPoller } from "../src/worker/watcher-loop";
import {
  AlwaysAcceptedKyc,
  FakeLinkRepository,
  FakeOffRampStateRepository,
  FakeRefundRepository,
  FakeTelemetryRepository,
  FakeWebhookRepository,
} from "./fakes";

// Recorded Horizon testnet responses, shared with @checkout/stellar's own
// lookup tests (see packages/stellar/test/fixtures/README.md). The refund
// confirmation is driven through the real lookup over these bodies, so a
// wrong reading of Horizon's fields fails here instead of agreeing with the
// test's own guess.
const FIXTURES = new URL("../../../packages/stellar/test/fixtures/", import.meta.url);
function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8")) as T;
}

// tx 34f24746…: a successful payment to a muxed account. Horizon reports `to`
// as the G-address, `to_muxed` as the M-address and `to_muxed_id` the id.
const MUXED_TX_HASH = "34f247464efd9a90988c8143f9bd2de1b383c15b7e3bdca516201a485d635cea";
const MUXED_TO_G = "GAI6RTDRFHNIJ2UQQNS4H4HLE2JRDATZHEY5A5OSL2YP3VHDBS7NV774";
const MUXED_ID = "984123383";
const USDC = {
  code: "USDC",
  issuer: "GCZC3VUBR5SJSBTC5LNOBCL6YXEHORPVN3NWYT4MSBTJJ25VYM2X66YU",
};

// tx 2cae5d78…: a successful transaction with a MEMO_HASH memo, which Horizon
// returns as base64 of the digest.
const HASH_MEMO_TX_HASH = "2cae5d78e0b4c4b6ff746d1da52b475af6f192c367b27c2aac7923d0ab336e61";
const HASH_MEMO_TO_G = "GD64X2WOT23F3INTH3IXP4B4YGEPGPW6ZGXWQSGTFNQPUCGRN7WWAKQS";
const HASH_MEMO_HEX = "b4a91f30b5c2e185fb32d74e0e9518904dc07af5d8594606fe48ad20ed280872";
const HASH_MEMO_BASE64 = "tKkfMLXC4YX7MtdODpUYkE3AevXYWUYG/kitIO0oCHI=";

// tx 15a10e6e…: a successful transaction with a MEMO_TEXT memo.
const TEXT_MEMO_TX_HASH = "15a10e6e23abb4edb08a6a586b2a63125ea196c3383aec6a539c4fa7a376372f";
const TEXT_MEMO_TO_G = "GBCIPRYZBMSMTWGZEM35OAVCXKQMGXYSMIOZPPDPVWMUGKY3RJNDKRWY";
const TEXT_MEMO_ASSET = {
  code: "CDRY",
  issuer: "GCGGSHMK4QIHLUQFG57DEUOMWYIREKR3PIEWWJYZLPNFLSGWGSUHXZ7J",
};
const TEXT_MEMO = "CDRY:SECONDARY:OTC";

// tx 9c141499…: a failed transaction. Horizon has no `result_code` field; the
// code comes out of `result_xdr` (txFailed around a paymentNoTrust result).
const FAILED_TX_HASH = "9c141499e37b2b23072081c3de2dd8da89da23ca1dbf5a0cbcfd41256d6615e5";

const STELLAR: StellarConfig = {
  network: "testnet",
  horizonUrl: "https://horizon-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  usdcIssuer: USDC.issuer,
};

const SUCCESS: HorizonTransaction = {
  successful: true,
  memoType: null,
  memo: null,
  resultCode: null,
};

function payment(over: Partial<HorizonPayment> = {}): HorizonPayment {
  return {
    from: "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ",
    to: MUXED_TO_G,
    amount: "1565.9500000",
    asset: USDC,
    toMuxed: "MAI6RTDRFHNIJ2UQQNS4H4HLE2JRDATZHEY5A5OSL2YP3VHDBS7NUAAAAAADVKEH64CHM",
    toMuxedId: MUXED_ID,
    ...over,
  };
}

function refund(over: Partial<Refund> = {}): Refund {
  return {
    id: "rfd_1",
    linkId: "lnk_1",
    sellerId: "sel_1",
    paymentTxHash: "b".repeat(64),
    paymentOperationId: "1",
    destination: MUXED_TO_G,
    destinationMuxedId: MUXED_ID,
    memo: null,
    memoType: null,
    amount: "1565.95",
    asset: USDC,
    status: "submitted",
    txHash: MUXED_TX_HASH,
    failureReason: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over,
  };
}

/** The real lookup over a recorded transaction and payments response. */
function recordedHorizon(txFile: string, paymentsFile: string): HorizonLookup {
  const tx = fixture(txFile);
  const payments = fixture(paymentsFile);
  const fetchImpl = (async (url: string | URL) =>
    Response.json(String(url).includes("/payments") ? payments : tx)) as unknown as typeof fetch;
  return createHorizonLookup(STELLAR.horizonUrl, fetchImpl);
}

/** Horizon stub for the cases no recording can cover: 404, outages, overlap. */
class ScriptedHorizon implements HorizonLookup {
  txCalls = 0;
  paymentCalls = 0;
  private release!: () => void;
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  constructor(
    private readonly tx: HorizonTransaction | null | Error,
    private readonly payments: HorizonPayment[] = [],
    private readonly waitForGate = false,
  ) {}

  async getTransaction(): Promise<HorizonTransaction | null> {
    this.txCalls++;
    if (this.waitForGate) await this.gate;
    if (this.tx instanceof Error) throw this.tx;
    return this.tx;
  }

  async getPayments(): Promise<HorizonPayment[]> {
    this.paymentCalls++;
    return this.payments;
  }

  open(): void {
    this.release();
  }
}

function makeService(horizon: HorizonLookup, refunds = new FakeRefundRepository()) {
  const service = new LinkService({
    links: new FakeLinkRepository(),
    sellers: {
      findById: async () => null,
      findByWallet: async () => null,
      createIfAbsent: async () => {
        throw new Error("not used in these tests");
      },
      savePayoutFields: async () => {},
      saveProfileKind: async () => {},
    },
    webhooks: new FakeWebhookRepository(),
    rail: {
      async assertCanReceive() {},
      buildRequest() {
        throw new Error("not used in these tests");
      },
      isValidDestination() {
        return true;
      },
    },
    offramp: new DisabledOffRamp(),
    offrampState: new FakeOffRampStateRepository(),
    kyc: new AlwaysAcceptedKyc(),
    stellar: STELLAR,
    telemetry: new FakeTelemetryRepository(),
    correlation: "memo",
    webhookGuard: async () => ({ ok: true }) as const,
    refunds,
    horizon,
  });
  return { service, refunds };
}

function recordingLogger(): { logger: Logger; errors: Array<Record<string, unknown>> } {
  const errors: Array<Record<string, unknown>> = [];
  const logger: Logger = {
    child: () => logger,
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: (...args: unknown[]) => {
      const first = args[0];
      if (first && typeof first === "object") errors.push(first as Record<string, unknown>);
    },
  };
  return { logger, errors };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("refundPaysDestination (issue #538)", () => {
  const recorded: HorizonPayment = {
    from: "GAUQYKKRUIDH4MMW562Z2NCGSG4YP7DWZQ367OV4HMTO5MHBP4ZDOLI7",
    to: MUXED_TO_G,
    amount: "1565.9500000",
    asset: USDC,
    toMuxed: "MAI6RTDRFHNIJ2UQQNS4H4HLE2JRDATZHEY5A5OSL2YP3VHDBS7NUAAAAAADVKEH64CHM",
    toMuxedId: MUXED_ID,
  };

  it("matches a muxed refund against Horizon's G-address plus muxed id", () => {
    expect(refundPaysDestination(refund(), recorded)).toBe(true);
    // Leading zeros in the stored id are not a different sub-account.
    expect(refundPaysDestination(refund({ destinationMuxedId: `00${MUXED_ID}` }), recorded)).toBe(true);
  });

  it("rejects a different muxed id, a plain refund, and another destination", () => {
    expect(refundPaysDestination(refund({ destinationMuxedId: "42" }), recorded)).toBe(false);
    expect(refundPaysDestination(refund({ destinationMuxedId: null }), recorded)).toBe(false);
    expect(refundPaysDestination(refund({ destination: TEXT_MEMO_TO_G }), recorded)).toBe(false);
  });

  it("matches a plain G-address payment when the refund names no sub-account", () => {
    const plain = payment({ toMuxed: null, toMuxedId: null, amount: "5.0000000" });
    expect(refundPaysDestination(refund({ destinationMuxedId: null }), plain)).toBe(true);
  });
});

describe("refundMemoMatches (issue #538)", () => {
  it("matches a stored hex MEMO_HASH against Horizon's base64, whatever the bytes", () => {
    const tx: HorizonTransaction = { ...SUCCESS, memoType: "hash", memo: HASH_MEMO_BASE64 };
    expect(refundMemoMatches(refund({ memo: HASH_MEMO_HEX, memoType: "hash" }), tx)).toBe(true);
    // Upper-case hex and a base64 stored value are the same digest too.
    expect(refundMemoMatches(refund({ memo: HASH_MEMO_HEX.toUpperCase(), memoType: "hash" }), tx)).toBe(true);
    expect(refundMemoMatches(refund({ memo: HASH_MEMO_BASE64, memoType: "hash" }), tx)).toBe(true);
    // A digest that starts with zero bytes must still compare byte for byte.
    const zeroDigest = `00${"1".repeat(62)}`;
    const zeroTx: HorizonTransaction = {
      ...SUCCESS,
      memoType: "hash",
      memo: Buffer.from(zeroDigest, "hex").toString("base64"),
    };
    expect(refundMemoMatches(refund({ memo: zeroDigest, memoType: "hash" }), zeroTx)).toBe(true);
    expect(refundMemoMatches(refund({ memo: HASH_MEMO_HEX, memoType: "text" }), tx)).toBe(false);
  });

  it("matches a MEMO_ID without its leading zeros", () => {
    const tx: HorizonTransaction = { ...SUCCESS, memoType: "id", memo: "304894830" };
    expect(refundMemoMatches(refund({ memo: "0304894830", memoType: "id" }), tx)).toBe(true);
    expect(refundMemoMatches(refund({ memo: "304894830", memoType: "id" }), tx)).toBe(true);
    expect(refundMemoMatches(refund({ memo: "0304894831", memoType: "id" }), tx)).toBe(false);
  });

  it("matches a MEMO_TEXT as text", () => {
    const tx: HorizonTransaction = { ...SUCCESS, memoType: "text", memo: TEXT_MEMO };
    expect(refundMemoMatches(refund({ memo: TEXT_MEMO, memoType: "text" }), tx)).toBe(true);
    expect(refundMemoMatches(refund({ memo: "something else", memoType: "text" }), tx)).toBe(false);
    // A seller's text memo compared against Horizon's base64 must not match.
    expect(
      refundMemoMatches(
        refund({ memo: Buffer.from(TEXT_MEMO).toString("base64"), memoType: "text" }),
        tx,
      ),
    ).toBe(false);
  });

  it("requires no memo when the refund has none", () => {
    expect(refundMemoMatches(refund({ memo: null, memoType: null }), SUCCESS)).toBe(true);
  });
});

describe("LinkService.pollRefunds (issue #538)", () => {
  it("confirms a muxed-account refund from the recorded Horizon response", async () => {
    const { service, refunds } = makeService(
      recordedHorizon("horizon-transaction-muxed-payment.json", "horizon-payments-muxed-payment.json"),
    );
    await refunds.create(refund());

    await service.pollRefunds();

    expect(await refunds.findById("rfd_1")).toMatchObject({ status: "confirmed", failureReason: null });
  });

  it("does not confirm a refund whose muxed id is not the one paid", async () => {
    const { service, refunds } = makeService(
      recordedHorizon("horizon-transaction-muxed-payment.json", "horizon-payments-muxed-payment.json"),
    );
    const { logger, errors } = recordingLogger();
    await refunds.create(refund({ destinationMuxedId: "42" }));

    await service.pollRefunds({ logger });

    expect(await refunds.findById("rfd_1")).toMatchObject({
      status: "failed",
      failureReason: "ledger_mismatch",
    });
    expect(errors[0]).toMatchObject({ event: "refund.ledger_mismatch", mismatch: "destination" });
  });

  it("confirms a hex-stored MEMO_HASH refund against Horizon's base64 memo", async () => {
    const { service, refunds } = makeService(
      recordedHorizon("horizon-transaction-hash-memo.json", "horizon-payments-hash-memo.json"),
    );
    await refunds.create(
      refund({
        txHash: HASH_MEMO_TX_HASH,
        destination: HASH_MEMO_TO_G,
        destinationMuxedId: null,
        amount: "0.0000001",
        asset: { code: "XLM", issuer: null },
        memo: HASH_MEMO_HEX,
        memoType: "hash",
      }),
    );

    await service.pollRefunds();

    expect(await refunds.findById("rfd_1")).toMatchObject({ status: "confirmed", failureReason: null });
  });

  it("fails a MEMO_HASH refund whose stored digest is a different one", async () => {
    const { service, refunds } = makeService(
      recordedHorizon("horizon-transaction-hash-memo.json", "horizon-payments-hash-memo.json"),
    );
    const { logger, errors } = recordingLogger();
    await refunds.create(
      refund({
        txHash: HASH_MEMO_TX_HASH,
        destination: HASH_MEMO_TO_G,
        destinationMuxedId: null,
        amount: "0.0000001",
        asset: { code: "XLM", issuer: null },
        memo: "1".repeat(64),
        memoType: "hash",
      }),
    );

    await service.pollRefunds({ logger });

    expect(await refunds.findById("rfd_1")).toMatchObject({
      status: "failed",
      failureReason: "ledger_mismatch",
    });
    expect(errors[0]).toMatchObject({ mismatch: "memo" });
  });

  it("confirms a MEMO_TEXT refund from the recorded response", async () => {
    const { service, refunds } = makeService(
      recordedHorizon("horizon-transaction-text-memo.json", "horizon-payments-text-memo.json"),
    );
    await refunds.create(
      refund({
        txHash: TEXT_MEMO_TX_HASH,
        destination: TEXT_MEMO_TO_G,
        destinationMuxedId: null,
        amount: "31056.41",
        asset: TEXT_MEMO_ASSET,
        memo: TEXT_MEMO,
        memoType: "text",
      }),
    );

    await service.pollRefunds();

    expect(await refunds.findById("rfd_1")).toMatchObject({ status: "confirmed", failureReason: null });
  });

  it("fails a transaction Horizon recorded as unsuccessful, with the result_xdr code", async () => {
    const { service, refunds } = makeService(
      recordedHorizon("horizon-transaction-failed-payment.json", "horizon-payments-failed-payment.json"),
    );
    await refunds.create(refund({ txHash: FAILED_TX_HASH }));

    await service.pollRefunds();

    expect(await refunds.findById("rfd_1")).toMatchObject({
      status: "failed",
      failureReason: "op_no_trust",
    });
  });

  it("fails a submitted refund with no transaction hash", async () => {
    const { service, refunds } = makeService(new ScriptedHorizon(null));
    await refunds.create(refund({ txHash: null }));

    await service.pollRefunds();

    expect(await refunds.findById("rfd_1")).toMatchObject({
      status: "failed",
      failureReason: "missing_tx_hash",
    });
  });

  it("fails a successful transaction that pays the wrong amount", async () => {
    const horizon = new ScriptedHorizon(SUCCESS, [payment({ amount: "4.9999999" })]);
    const { service, refunds } = makeService(horizon);
    const { logger, errors } = recordingLogger();
    await refunds.create(refund({ amount: "5" }));

    await service.pollRefunds({ logger });

    expect(await refunds.findById("rfd_1")).toMatchObject({
      status: "failed",
      failureReason: "ledger_mismatch",
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ event: "refund.ledger_mismatch", mismatch: "amount" });
  });

  it("treats a different asset as ledger_mismatch", async () => {
    const horizon = new ScriptedHorizon(SUCCESS, [payment({ asset: { code: "USDC", issuer: "GOTHERISSUER" } })]);
    const { service, refunds } = makeService(horizon);
    const { logger, errors } = recordingLogger();
    await refunds.create(refund());

    await service.pollRefunds({ logger });

    expect(await refunds.findById("rfd_1")).toMatchObject({
      status: "failed",
      failureReason: "ledger_mismatch",
    });
    expect(errors[0]).toMatchObject({ mismatch: "asset" });
  });

  it("leaves a 404 refund submitted before ten minutes, then fails it as not_found_on_ledger", async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 10, 27, 12, 0, 0);
    vi.setSystemTime(now);
    const horizon = new ScriptedHorizon(null);
    const { service, refunds } = makeService(horizon);
    await refunds.create(refund({ updatedAt: now - 9 * 60_000 }));

    await service.pollRefunds();
    expect((await refunds.findById("rfd_1"))?.status).toBe("submitted");

    // Ten minutes after submission: still unknown, so it never reached a ledger.
    vi.setSystemTime(now + 60_000);
    await service.pollRefunds();

    expect(await refunds.findById("rfd_1")).toMatchObject({
      status: "failed",
      failureReason: "not_found_on_ledger",
    });
  });

  it("leaves the refund submitted when Horizon errors", async () => {
    const horizon = new ScriptedHorizon(new Error("Horizon answered HTTP 502"));
    const { service, refunds } = makeService(horizon);
    await refunds.create(refund());

    await service.pollRefunds();

    expect((await refunds.findById("rfd_1"))?.status).toBe("submitted");
  });

  it("does not settle the same refund twice when two ticks overlap", async () => {
    const horizon = new ScriptedHorizon(SUCCESS, [payment()], true);
    const { service, refunds } = makeService(horizon);
    await refunds.create(refund());

    const first = service.pollRefunds();
    const second = service.pollRefunds();
    horizon.open();
    await Promise.all([first, second]);

    // The second tick skipped the in-flight refund rather than looking it up.
    expect(horizon.txCalls).toBe(1);
    expect(await refunds.findById("rfd_1")).toMatchObject({ status: "confirmed" });
  });
});

describe("startRefundPoller (issue #538)", () => {
  it("does not start when REFUNDS_ENABLED is off", async () => {
    vi.useFakeTimers();
    const pollRefunds = vi.fn(async () => {});
    const stop = startRefundPoller({ pollRefunds }, 1_000, { enabled: false });

    await vi.advanceTimersByTimeAsync(5_000);

    expect(pollRefunds).not.toHaveBeenCalled();
    stop();
  });

  it("polls on each interval when enabled, without overlapping ticks", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pollRefunds = vi.fn(() => gate);
    const stop = startRefundPoller({ pollRefunds }, 1_000, { enabled: true, logger: NOOP_LOGGER });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollRefunds).toHaveBeenCalledTimes(1);

    // Still running: the next interval must not start a second poll.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollRefunds).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollRefunds).toHaveBeenCalledTimes(2);

    stop();
  });
});
