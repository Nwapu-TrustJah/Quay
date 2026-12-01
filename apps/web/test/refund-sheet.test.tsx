// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Account, Asset, BASE_FEE, Keypair, Memo, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentLink, Refund } from "@checkout/core";

// The real api client runs over a faked `fetch`, so every refusal here goes
// through the same code mapping a real response would. The bodies are the ones
// the refund routes answer with.

const flags = vi.hoisted(() => ({ refunds: true }));
const walletMock = vi.hoisted(() => ({ signTransaction: vi.fn() }));

vi.mock("../lib/wallet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/wallet")>();
  return { ...actual, signTransaction: walletMock.signTransaction };
});

vi.mock("../app/components/dashboard/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app/components/dashboard/config")>();
  return {
    ...actual,
    get REFUNDS_ENABLED() {
      return flags.refunds;
    },
  };
});

import type { RefundPayment } from "../lib/api";
import RefundSheet from "../app/components/RefundSheet";
import { PaymentRow, type RowActions } from "../app/components/dashboard/PaymentsView";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC = { code: "USDC", issuer: ISSUER };
const SELLER = Keypair.random().publicKey();
const BUYER = Keypair.random().publicKey();
const PAYER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();

const PAYMENT: RefundPayment = {
  linkId: "lnk_1",
  txHash: "a".repeat(64),
  operationId: "12345",
  payer: PAYER,
  amount: "10",
  asset: USDC,
  ledger: 42,
  createdAt: 1_700_000_000_000,
};

function refund(over: Partial<Refund> = {}): Refund {
  return {
    id: "rfd_1",
    linkId: "lnk_1",
    sellerId: "sel_1",
    paymentTxHash: PAYMENT.txHash,
    paymentOperationId: "12345",
    destination: BUYER,
    destinationMuxedId: null,
    memo: "refund REF-1",
    memoType: "text",
    amount: "10",
    asset: USDC,
    status: "submitted",
    unsignedTxHash: "c".repeat(64),
    txHash: "c".repeat(64),
    failureReason: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...over,
  };
}

/** The unsigned transaction the API would return for this request. */
function preparedXdr(
  input: { amount: string; memo?: string; memoType?: "text" | "id" | "hash" },
  over: { destination?: string; amount?: string; source?: string; memo?: Memo } = {},
): string {
  const memo =
    over.memo ??
    (input.memo === undefined
      ? Memo.text("refund REF-1")
      : input.memoType === "id"
        ? Memo.id(input.memo)
        : input.memoType === "hash"
          ? Memo.hash(input.memo)
          : Memo.text(input.memo));
  return new TransactionBuilder(new Account(over.source ?? SELLER, "1"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: over.destination ?? BUYER,
        asset: new Asset("USDC", ISSUER),
        amount: over.amount ?? input.amount,
      }),
    )
    .addMemo(memo)
    .setTimeout(300)
    .build()
    .toXDR();
}

type Reply = [status: number, body: unknown] | "network-error";

interface FakeApi {
  preflight: (amount: string) => Reply | Promise<Reply>;
  prepare: (input: { payment: string; amount: string; memo?: string; memoType?: "text" | "id" | "hash" }) => Reply;
  submit: (body: { signedXdr: string }) => Reply;
  rows: () => Refund[];
  calls: { preflight: string[]; prepare: Array<Record<string, string>>; submit: Array<{ signedXdr: string }> };
}

let api: FakeApi;

function fakeApi(): FakeApi {
  return {
    preflight: () => [200, { ok: true, destination: BUYER, memoRequired: false }],
    prepare: (input) => [
      201,
      {
        refundId: "rfd_1",
        xdr: preparedXdr(input),
        networkPassphrase: Networks.TESTNET,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    ],
    submit: () => [200, { txHash: "c".repeat(64), outcome: "submitted" }],
    rows: () => [],
    calls: { preflight: [], prepare: [], submit: [] },
  };
}

async function serve(url: string, init?: RequestInit): Promise<Response> {
  const { pathname, searchParams } = new URL(url, "http://api.test");
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  let reply: Reply;
  if (pathname.endsWith("/refunds/preflight")) {
    const amount = searchParams.get("amount")!;
    api.calls.preflight.push(amount);
    reply = await api.preflight(amount);
  } else if (pathname.endsWith("/submit")) {
    api.calls.submit.push(body);
    reply = api.submit(body);
  } else if (pathname.endsWith("/refunds") && init?.method === "POST") {
    api.calls.prepare.push(body);
    reply = api.prepare(body);
  } else if (pathname.endsWith("/refunds")) {
    reply = [200, { refunds: api.rows(), summary: { refundedAmount: "0", pendingAmount: "0", fullyRefunded: false } }];
  } else if (pathname.endsWith("/payments")) {
    reply = [200, { payments: [PAYMENT] }];
  } else {
    reply = [404, { error: "not_found" }];
  }
  if (reply === "network-error") throw new TypeError("fetch failed");
  return new Response(JSON.stringify(reply[1]), { status: reply[0], headers: { "content-type": "application/json" } });
}

function link(over: Record<string, unknown> = {}): PaymentLink {
  return {
    id: "lnk_1",
    reference: "REF-1",
    title: "Order 1",
    amount: "10",
    paidAmount: "10",
    asset: USDC,
    destination: SELLER,
    status: "paid",
    createdAt: 1,
    updatedAt: 2,
    expiresAt: null,
    ...over,
  } as unknown as PaymentLink;
}

function rowActions(): RowActions {
  return {
    copied: null,
    onCopy: vi.fn(),
    onCashOut: vi.fn(),
    onPendingTransfer: vi.fn(),
    onRefund: vi.fn(),
    cashOutBlocked: false,
    anchorAuth: null,
    now: Date.now(),
  };
}

let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const onSubmitted = vi.fn();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.clearAllMocks();
  flags.refunds = true;
  api = fakeApi();
  vi.stubGlobal("fetch", vi.fn(serve));
  walletMock.signTransaction.mockResolvedValue("SIGNED_XDR");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Lets timers up to `ms` run and the promises behind them settle. */
async function advance(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function open(over: Partial<ComponentProps<typeof RefundSheet>> = {}) {
  await act(async () => {
    root.render(
      <RefundSheet
        linkId="lnk_1"
        linkDestination={SELLER}
        asset={USDC}
        payments={[PAYMENT]}
        refunds={[]}
        connectedWallet={SELLER}
        onClose={onClose}
        onSubmitted={onSubmitted}
        {...over}
      />,
    );
  });
  await advance();
  await advance();
}

const $ = <T extends HTMLElement>(selector: string) => container.querySelector(selector) as T;
const submitButton = () => $<HTMLButtonElement>('button[type="submit"]');
const checkbox = () => $<HTMLInputElement>('input[type="checkbox"]');
const button = (label: string) =>
  Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label);
const text = () => container.textContent ?? "";

async function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await advance(300);
}

async function choose(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
  await advance();
  await advance();
}

async function confirmAndSubmit() {
  await click(checkbox());
  expect(submitButton().disabled).toBe(false);
  await click(submitButton());
}

describe("refund action visibility", () => {
  async function renderRow(paymentLink: PaymentLink, actions = rowActions()) {
    await act(async () => root.render(<PaymentRow link={paymentLink} actions={actions} />));
    return actions;
  }

  it("is hidden when NEXT_PUBLIC_REFUNDS_ENABLED is off", async () => {
    flags.refunds = false;
    await renderRow(link());
    expect(text()).not.toContain("Refund");
  });

  it("is hidden when the payment has nothing refundable", async () => {
    await renderRow(link({ paidAmount: "0" }));
    expect(text()).not.toContain("Refund");
    await renderRow(link({ refundSummary: { refundedAmount: "10", pendingAmount: "0", fullyRefunded: true } }));
    expect(text()).not.toContain("Refund");
  });

  it("opens the refund sheet for a paid payment with money left", async () => {
    const actions = await renderRow(link());
    await click(button("Refund")!);
    expect(actions.onRefund).toHaveBeenCalledWith("lnk_1");
  });
});

describe("RefundSheet form", () => {
  it("blocks a partial amount above what is refundable, and checks the amount it will send", async () => {
    await open();
    await click($('input[value="part"]'));
    const amount = $<HTMLInputElement>("#rf-amount");
    await type(amount, "11");
    expect(text()).toContain("more than the 10 USDC still refundable");
    expect(submitButton().disabled).toBe(true);

    await type(amount, "4.5");
    expect(api.calls.preflight.at(-1)).toBe("4.5");
    await confirmAndSubmit();
    expect(api.calls.prepare).toMatchObject([{ payment: `${PAYMENT.txHash}:12345`, amount: "4.5" }]);
    expect(api.calls.submit).toEqual([{ signedXdr: "SIGNED_XDR" }]);
  });

  it("shows no destination and stays blocked until the preflight succeeds", async () => {
    let answer!: (reply: Reply) => void;
    api.preflight = () => new Promise<Reply>((resolve) => (answer = resolve));
    await open();

    expect(text()).toContain("Checking the buyer's account");
    // The recorded payer is not a checked destination.
    expect($(".refund-dest code").textContent).not.toContain(PAYER);
    expect(checkbox().disabled).toBe(true);
    expect(submitButton().disabled).toBe(true);

    await act(async () =>
      answer([422, { error: "refund_destination_cannot_receive", reason: "no_trustline", message: "Add a trustline." }]),
    );
    await advance();
    expect(text()).toContain("Add a trustline.");
    expect($(".refund-dest code").textContent).not.toContain(PAYER);
    expect(submitButton().disabled).toBe(true);

    api.preflight = () => [200, { ok: true, destination: BUYER, memoRequired: false }];
    await click(button("Check again")!);
    expect($(".refund-dest code").textContent).toBe(BUYER);
  });

  it.each([
    ["text", "deposit 7781", "deposit 7781"],
    ["id", "007", "007"],
    ["hash", "AB".repeat(32), "AB".repeat(32)],
  ])("requires the buyer's memo and sends it as %s", async (memoType, memo, sentMemo) => {
    api.preflight = () => [200, { ok: true, destination: BUYER, memoRequired: true }];
    await open();
    await click(checkbox());
    expect(text()).toContain("Add the buyer's deposit memo before sending");
    expect(submitButton().disabled).toBe(true);

    await choose($<HTMLSelectElement>("#rf-memo-type"), memoType);
    await type($<HTMLInputElement>("#rf-memo"), memo);
    await click(submitButton());

    expect(api.calls.prepare).toMatchObject([{ memo: sentMemo, memoType }]);
    expect(walletMock.signTransaction).toHaveBeenCalledTimes(1);
  });

  it("refuses a memo that does not fit the chosen type", async () => {
    api.preflight = () => [200, { ok: true, destination: BUYER, memoRequired: true }];
    await open();
    await click(checkbox());
    await choose($<HTMLSelectElement>("#rf-memo-type"), "id");
    await type($<HTMLInputElement>("#rf-memo"), "not-a-number");
    expect(text()).toContain("digits only");
    expect(submitButton().disabled).toBe(true);
  });

  it("blocks a wallet that does not match the link destination", async () => {
    await open({ connectedWallet: OTHER });
    await click(checkbox());
    expect(text()).toContain("connected wallet must match the link destination");
    expect(submitButton().disabled).toBe(true);
  });

  it.each([
    ["destination", { destination: OTHER }],
    ["amount", { amount: "9" }],
    ["source account", { source: OTHER }],
    ["memo", { memo: Memo.text("something else") }],
  ])("asks the wallet for nothing when the prepared %s differs from the screen", async (field, over) => {
    api.prepare = (input) => [
      201,
      {
        refundId: "rfd_1",
        xdr: preparedXdr(input, over),
        networkPassphrase: Networks.TESTNET,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    ];
    await open();
    await confirmAndSubmit();

    expect(text()).toContain(`does not match this screen (${field}). Nothing was signed.`);
    expect(walletMock.signTransaction).not.toHaveBeenCalled();
    expect(api.calls.submit).toEqual([]);
  });

  it("signs the same prepared refund again after a cancelled wallet prompt", async () => {
    walletMock.signTransaction.mockRejectedValueOnce(new Error("User declined"));
    await open();
    await confirmAndSubmit();
    expect(text()).toContain("wallet request was cancelled");
    expect(api.calls.submit).toEqual([]);

    await click(submitButton());
    expect(api.calls.prepare).toHaveLength(1);
    expect(walletMock.signTransaction).toHaveBeenCalledTimes(2);
    expect(walletMock.signTransaction.mock.calls[1]).toEqual(walletMock.signTransaction.mock.calls[0]);
    expect(api.calls.submit).toHaveLength(1);
  });

  it("says what holds the amount when an unsigned refund reserves it", async () => {
    await open({ refunds: [refund({ status: "prepared", txHash: null, createdAt: Date.now() })] });
    expect(text()).toContain("waiting to be signed");
    expect(text()).toContain("frees up at");
  });
});

describe("RefundSheet after the submit", () => {
  it("offers to start again when the prepared refund expired", async () => {
    api.submit = () => [409, { error: "refund_expired" }];
    await open();
    await confirmAndSubmit();

    expect(text()).toContain("expired before it was signed");
    await click(button("Start again")!);
    expect(text()).toContain("Refund this payment");
    expect(button("Start again")).toBeUndefined();
  });

  it.each([
    ["payment_rejected", "payment rejected", "tx_insufficient_fee", []],
    ["insufficient_balance", "insufficient balance", "tx_failed", ["op_underfunded"]],
  ])("shows Horizon's rejection (%s)", async (reason, words, transaction, operations) => {
    api.submit = () => [409, { error: "payment_rejected", reason, resultCodes: { transaction, operations } }];
    await open();
    await confirmAndSubmit();

    expect(text()).toContain(`Horizon rejected the refund (${words}): ${operations[0] ?? transaction}. No money moved.`);
    expect(submitButton()).toBeTruthy();
  });

  it.each([
    ["a dropped connection", "network-error" as Reply],
    ["a gateway timeout", [504, { error: "gateway_timeout" }] as Reply],
    ["an unclear answer from Horizon", [202, { txHash: "c".repeat(64), outcome: "unknown" }] as Reply],
  ])("never brings the form back after %s", async (_name, reply) => {
    api.submit = () => reply;
    api.rows = () => [refund({ status: "submitted" })];
    await open();
    await confirmAndSubmit();
    await advance(3_000);

    expect(text()).toContain("Checking whether the refund was sent");
    expect(text()).toContain("Don't refund this payment again");
    expect(submitButton()).toBeNull();
    expect(button("Send the same refund again")).toBeUndefined();
    expect(api.calls.prepare).toHaveLength(1);
    expect(api.calls.submit).toHaveLength(1);
  });

  it("resends the same signed transaction, never a new one, when Quay did not receive it", async () => {
    api.submit = () => "network-error";
    api.rows = () => [refund({ status: "prepared", txHash: null })];
    await open();
    await confirmAndSubmit();
    await advance(3_000);

    api.submit = () => [200, { txHash: "c".repeat(64), outcome: "submitted" }];
    await click(button("Send the same refund again")!);

    expect(api.calls.submit).toEqual([{ signedXdr: "SIGNED_XDR" }, { signedXdr: "SIGNED_XDR" }]);
    expect(api.calls.prepare).toHaveLength(1);
    expect(walletMock.signTransaction).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Refund sent, waiting for the network");
  });

  it("shows the pending message until the ledger confirms", async () => {
    let status: Refund["status"] = "submitted";
    api.rows = () => [refund({ status })];
    await open();
    await confirmAndSubmit();
    await advance(3_000);
    expect(text()).toContain("Refund sent, waiting for the network");
    expect(onSubmitted).not.toHaveBeenCalled();

    status = "confirmed";
    await advance(3_000);
    expect(text()).toContain("Refund confirmed");
    expect(onSubmitted).toHaveBeenCalledTimes(1);
  });

  it("says when the ledger never recorded it", async () => {
    api.rows = () => [refund({ status: "failed", failureReason: "not_found_on_ledger" })];
    await open();
    await confirmAndSubmit();
    await advance(3_000);
    expect(text()).toContain("The network never recorded this refund. No money moved.");
  });
});

describe("RefundSheet accessibility", () => {
  it("is a labelled dialog with a focus trap, and Escape closes it", async () => {
    await open();
    const dialog = $<HTMLElement>('[role="dialog"]');
    const heading = dialog.querySelector("h2") as HTMLElement;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe(heading.id);
    expect(document.activeElement).toBe(heading);

    const items = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])",
      ),
    );
    items.at(-1)!.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => void items.at(-1)!.dispatchEvent(tab));
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(items[0]);

    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => void document.activeElement!.dispatchEvent(escape));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
