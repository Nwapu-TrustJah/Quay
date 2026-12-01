import { afterEach, describe, expect, it, vi } from "vitest";
import { NOOP_LOGGER, type Logger, type Refund } from "@checkout/core";
import {
  createHorizonLookup,
  type HorizonPayment,
  type HorizonTransaction,
  type RefundHorizonLookup,
  type StellarConfig,
} from "@checkout/stellar";
import { readFileSync } from "node:fs";
import { DisabledOffRamp } from "@checkout/offramp";
import { LinkService } from "../src/services/link-service";
import { startRefundPoller } from "../src/worker/watcher-loop";
import {
  AlwaysAcceptedKyc,
  FakeLinkRepository,
  FakeOffRampStateRepository,
  FakeRefundRepository,
  FakeTelemetryRepository,
  FakeWebhookRepository,
} from "./fakes";

const HASH = "3b1f0c9d8e7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c";
const BUYER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const REFUNDER = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";
const USDC = {
  code: "USDC",
  issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
};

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
  return { from: REFUNDER, to: BUYER, amount: "5.0000000", asset: USDC, ...over };
}

function refund(over: Partial<Refund> = {}): Refund {
  return {
    id: "rfd_1",
    linkId: "lnk_1",
    sellerId: "sel_1",
    paymentTxHash: "b".repeat(64),
    paymentOperationId: "1",
    destination: BUYER,
    destinationMuxedId: null,
    memo: null,
    memoType: null,
    amount: "5",
    asset: USDC,
    status: "submitted",
    unsignedTxHash: HASH,
    txHash: HASH,
    failureReason: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over,
  };
}

/** Horizon stub: one transaction, one set of payments, optional gate. */
class ScriptedHorizon implements RefundHorizonLookup {
  /** Close time of the newest ledger this Horizon has read; far ahead unless set. */
  latestLedger = Number.MAX_SAFE_INTEGER;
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

  async latestLedgerClosedAt(): Promise<number> {
    return this.latestLedger;
  }

  open(): void {
    this.release();
  }
}

function makeService(horizon: RefundHorizonLookup, refunds = new FakeRefundRepository()) {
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

describe("LinkService.pollRefunds (issue #538)", () => {
  it("confirms a successful transaction that pays the stored refund", async () => {
    const horizon = new ScriptedHorizon(SUCCESS, [payment()]);
    const { service, refunds } = makeService(horizon);
    await refunds.create(refund());

    await service.pollRefunds();

    expect(await refunds.findById("rfd_1")).toMatchObject({
      status: "confirmed",
      failureReason: null,
    });
  });

  it("confirms a refund to a muxed account when the muxed id matches", async () => {
    // Horizon's shape: `to` is the G-address, the M-address is beside it.
    const muxed = "MA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const horizon = new ScriptedHorizon(SUCCESS, [payment({ toMuxed: muxed, toMuxedId: "42" })]);
    const { service, refunds } = makeService(horizon);
    await refunds.create(refund({ destinationMuxedId: "42" }));

    await service.pollRefunds();

    expect((await refunds.findById("rfd_1"))?.status).toBe("confirmed");
  });

  it("confirms when the required memo is on the transaction", async () => {
    const horizon = new ScriptedHorizon(
      { ...SUCCESS, memoType: "text", memo: "deposit 7781" },
      [payment()],
    );
    const { service, refunds } = makeService(horizon);
    await refunds.create(refund({ memo: "deposit 7781", memoType: "text" }));

    await service.pollRefunds();

    expect((await refunds.findById("rfd_1"))?.status).toBe("confirmed");
  });

  it("fails a transaction that is on the ledger with successful: false, keeping the result code", async () => {
    const horizon = new ScriptedHorizon(
      { successful: false, memoType: null, memo: null, resultCode: "op_underfunded" },
      [],
    );
    const { service, refunds } = makeService(horizon);
    await refunds.create(refund());

    await service.pollRefunds();

    expect(await refunds.findById("rfd_1")).toMatchObject({
      status: "failed",
      failureReason: "op_underfunded",
    });
  });

  it("fails a successful transaction that does not match the prepared refund, and logs at error level", async () => {
    const horizon = new ScriptedHorizon(SUCCESS, [payment({ amount: "4.9999999" })]);
    const { service, refunds } = makeService(horizon);
    const { logger, errors } = recordingLogger();
    await refunds.create(refund());

    await service.pollRefunds({ logger });

    expect(await refunds.findById("rfd_1")).toMatchObject({
      status: "failed",
      failureReason: "ledger_mismatch",
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ event: "refund.ledger_mismatch", mismatch: "amount" });
  });

  it("treats a different destination, asset or memo as ledger_mismatch", async () => {
    const cases: Array<{ name: string; horizon: ScriptedHorizon; refund: Partial<Refund> }> = [
      {
        name: "destination",
        horizon: new ScriptedHorizon(SUCCESS, [payment({ to: REFUNDER })]),
        refund: {},
      },
      {
        name: "asset",
        horizon: new ScriptedHorizon(SUCCESS, [
          payment({ asset: { code: "USDC", issuer: "GOTHERISSUER" } }),
        ]),
        refund: {},
      },
      {
        name: "memo",
        horizon: new ScriptedHorizon(
          { ...SUCCESS, memoType: "text", memo: "something else" },
          [payment()],
        ),
        refund: { memo: "deposit 7781", memoType: "text" },
      },
    ];

    for (const c of cases) {
      const { service, refunds } = makeService(c.horizon);
      const { logger, errors } = recordingLogger();
      await refunds.create(refund(c.refund));

      await service.pollRefunds({ logger });

      expect(await refunds.findById("rfd_1"), c.name).toMatchObject({
        status: "failed",
        failureReason: "ledger_mismatch",
      });
      expect(errors[0], c.name).toMatchObject({ event: "refund.ledger_mismatch", mismatch: c.name });
    }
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

describe("pollRefunds releases an amount only on evidence (review of #613)", () => {
  const TEN_MINUTES = 10 * 60_000;

  it("keeps a 404 refund submitted while Horizon has not read past its time bounds", async () => {
    const horizon = new ScriptedHorizon(null);
    const { service, refunds } = makeService(horizon);
    const createdAt = Date.now() - 2 * TEN_MINUTES;
    await refunds.create(refund({ createdAt, updatedAt: createdAt }));

    // Stuck at the moment the time bounds end: a ledger closing then could still hold it.
    horizon.latestLedger = createdAt + 300_000;
    await service.pollRefunds();
    expect((await refunds.findById("rfd_1"))?.status).toBe("submitted");

    horizon.latestLedger = createdAt + 305_000;
    await service.pollRefunds();
    expect(await refunds.findById("rfd_1")).toMatchObject({ status: "failed", failureReason: "not_found_on_ledger" });
  });

  it("keeps a successful refund whose payments Horizon does not list yet", async () => {
    const { service, refunds } = makeService(new ScriptedHorizon(SUCCESS, []));
    await refunds.create(refund());

    await service.pollRefunds();

    expect((await refunds.findById("rfd_1"))?.status).toBe("submitted");
  });

  it("fails a muxed payment under another id, or a muxed payment for a plain refund", async () => {
    for (const [over, paid] of [
      [{ destinationMuxedId: "42" }, payment({ toMuxedId: "43" })],
      [{ destinationMuxedId: "42" }, payment()],
      [{}, payment({ toMuxedId: "42" })],
    ] as [Partial<Refund>, HorizonPayment][]) {
      const { service, refunds } = makeService(new ScriptedHorizon(SUCCESS, [paid]));
      await refunds.create(refund(over));
      await service.pollRefunds({ logger: recordingLogger().logger });
      expect(await refunds.findById("rfd_1")).toMatchObject({ status: "failed", failureReason: "ledger_mismatch" });
    }
  });

  it("releases unsigned refunds whose time bounds have passed, and leaves fresh ones", async () => {
    const { service, refunds } = makeService(new ScriptedHorizon(null));
    await refunds.create(refund({ id: "rfd_old", status: "prepared", txHash: null, createdAt: Date.now() - 301_000 }));
    await refunds.create(
      refund({ id: "rfd_new", status: "prepared", txHash: null, unsignedTxHash: "c".repeat(64), createdAt: Date.now() }),
    );

    await service.pollRefunds();

    expect(await refunds.findById("rfd_old")).toMatchObject({ status: "failed", failureReason: "expired_unsigned" });
    expect((await refunds.findById("rfd_new"))?.status).toBe("prepared");
  });
});

// The real lookup over responses recorded from testnet, so the comparison is
// held to Horizon's own encodings.
describe("pollRefunds against recorded testnet transactions", () => {
  function recorded(name: string) {
    const read = (file: string) =>
      JSON.parse(
        readFileSync(
          new URL(`../../../packages/stellar/test/fixtures/horizon-${file}.json`, import.meta.url),
          "utf8",
        ),
      );
    const tx = read(`${name}-tx`);
    const payments = read(`${name}-payments`);
    const record = payments._embedded.records[0];
    const horizon = createHorizonLookup("https://horizon.example", (async (url: string | URL) =>
      Response.json(String(url).includes("/payments") ? payments : tx)) as unknown as typeof fetch);
    const row = refund({
      txHash: tx.hash,
      unsignedTxHash: tx.hash,
      destination: record.to,
      destinationMuxedId: record.to_muxed_id ?? null,
      amount: record.amount,
      asset:
        record.asset_type === "native"
          ? { code: "XLM", issuer: null }
          : { code: record.asset_code, issuer: record.asset_issuer },
      // Stored the way prepare stores it: a hash memo as hex, not base64.
      memo:
        tx.memo_type === "none"
          ? null
          : tx.memo_type === "hash"
            ? Buffer.from(tx.memo, "base64").toString("hex")
            : tx.memo,
      memoType: tx.memo_type === "none" ? null : tx.memo_type,
    });
    return { horizon, row };
  }

  async function settle(horizon: RefundHorizonLookup, row: Refund) {
    const { service, refunds } = makeService(horizon);
    await refunds.create(row);
    await service.pollRefunds({ logger: recordingLogger().logger });
    return refunds.findById(row.id);
  }

  it.each(["muxed", "hash", "id", "text"])("confirms the %s transaction", async (name) => {
    const { horizon, row } = recorded(name);
    expect(await settle(horizon, row)).toMatchObject({ status: "confirmed", failureReason: null });
  });

  it.each(["hash", "id", "text"])("fails the %s transaction when the stored memo differs", async (name) => {
    const { horizon, row } = recorded(name);
    const other = { hash: "0".repeat(64), id: "1", text: "other" }[name]!;
    expect(await settle(horizon, { ...row, memo: other })).toMatchObject({ failureReason: "ledger_mismatch" });
  });

  it("fails the failed transaction with its result code", async () => {
    const { horizon, row } = recorded("failed");
    expect(await settle(horizon, row)).toMatchObject({ status: "failed", failureReason: "op_no_destination" });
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
