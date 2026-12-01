import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createHorizonLookup } from "../src/horizon-lookup";

// Recorded Horizon testnet responses (issue #538), captured verbatim from
// https://horizon-testnet.stellar.org/transactions/<hash> and its `/payments`.
// See fixtures/README.md for the hashes and ledgers.
const MUXED_HASH = "34f247464efd9a90988c8143f9bd2de1b383c15b7e3bdca516201a485d635cea";
const HASH_MEMO_HASH = "2cae5d78e0b4c4b6ff746d1da52b475af6f192c367b27c2aac7923d0ab336e61";
const TEXT_MEMO_HASH = "15a10e6e23abb4edb08a6a586b2a63125ea196c3383aec6a539c4fa7a376372f";
const FAILED_HASH = "9c141499e37b2b23072081c3de2dd8da89da23ca1dbf5a0cbcfd41256d6615e5";

const USDC = {
  code: "USDC",
  issuer: "GCZC3VUBR5SJSBTC5LNOBCL6YXEHORPVN3NWYT4MSBTJJ25VYM2X66YU",
};
const SENDER = "GAUQYKKRUIDH4MMW562Z2NCGSG4YP7DWZQ367OV4HMTO5MHBP4ZDOLI7";
// The M-address the payment was addressed to, and its underlying G-address:
// Horizon reports `to` as the G-address even here.
const MUXED_TO = "MAI6RTDRFHNIJ2UQQNS4H4HLE2JRDATZHEY5A5OSL2YP3VHDBS7NUAAAAAADVKEH64CHM";
const MUXED_TO_G = "GAI6RTDRFHNIJ2UQQNS4H4HLE2JRDATZHEY5A5OSL2YP3VHDBS7NV774";

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;
}

function fetchFor(txBody: unknown, paymentsBody: unknown) {
  return vi.fn(async (url: string | URL) => {
    const u = String(url);
    if (u.includes("/payments")) return Response.json(paymentsBody);
    if (u.includes("/transactions/")) return Response.json(txBody);
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("createHorizonLookup (issue #538)", () => {
  it("reads a recorded payment to a muxed account with Horizon's field semantics", async () => {
    const fetchImpl = fetchFor(
      fixture("horizon-transaction-muxed-payment.json"),
      fixture("horizon-payments-muxed-payment.json"),
    );
    const horizon = createHorizonLookup("https://horizon.example/", fetchImpl);

    expect(await horizon.getTransaction(MUXED_HASH)).toEqual({
      successful: true,
      memoType: null,
      memo: null,
      resultCode: null,
    });

    const payments = await horizon.getPayments(MUXED_HASH);
    // `to` is the G-address even for a muxed payment; `to_muxed` is the
    // M-address and `to_muxed_id` its sub-account id.
    expect(payments).toEqual([
      {
        from: SENDER,
        to: MUXED_TO_G,
        amount: "1565.9500000",
        asset: USDC,
        toMuxed: MUXED_TO,
        toMuxedId: "984123383",
      },
    ]);
    expect(payments[0]!.to.startsWith("G")).toBe(true);
    expect(payments[0]!.toMuxed?.startsWith("M")).toBe(true);

    expect(fetchImpl).toHaveBeenCalledWith(
      `https://horizon.example/transactions/${MUXED_HASH}`,
      expect.anything(),
    );
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://horizon.example/transactions/${MUXED_HASH}/payments?limit=200`,
      expect.anything(),
    );
  });

  it("passes a recorded MEMO_HASH through as base64 of the digest", async () => {
    const fetchImpl = fetchFor(
      fixture("horizon-transaction-hash-memo.json"),
      fixture("horizon-payments-hash-memo.json"),
    );
    const horizon = createHorizonLookup("https://horizon.example", fetchImpl);

    const tx = await horizon.getTransaction(HASH_MEMO_HASH);
    const recorded = fixture<{ memo: string }>("horizon-transaction-hash-memo.json");

    expect(tx).toMatchObject({ successful: true, memoType: "hash" });
    // Verbatim: Horizon never returns the digest as hex, which is why a stored
    // hex memo only matches once both sides are decoded to bytes.
    expect(tx?.memo).toBe(recorded.memo);
    expect(Buffer.from(tx!.memo!, "base64")).toHaveLength(32);
  });

  it("passes a recorded MEMO_TEXT through as text, not base64", async () => {
    const fetchImpl = fetchFor(
      fixture("horizon-transaction-text-memo.json"),
      fixture("horizon-payments-text-memo.json"),
    );
    const horizon = createHorizonLookup("https://horizon.example", fetchImpl);

    expect(await horizon.getTransaction(TEXT_MEMO_HASH)).toMatchObject({
      successful: true,
      memoType: "text",
      memo: "CDRY:SECONDARY:OTC",
    });
  });

  it("decodes a failed transaction's result code from result_xdr", async () => {
    const txBody = fixture<Record<string, unknown>>("horizon-transaction-failed-payment.json");
    // Horizon's transaction resource has no `result_code`; only the XDR.
    expect(txBody).not.toHaveProperty("result_code");

    const fetchImpl = fetchFor(txBody, fixture("horizon-payments-failed-payment.json"));
    const horizon = createHorizonLookup("https://horizon.example", fetchImpl);

    // txFailed with a payment result of paymentNoTrust: the operation's code is
    // what explains the failure, so it wins over the generic `tx_failed`.
    expect(await horizon.getTransaction(FAILED_HASH)).toMatchObject({
      successful: false,
      resultCode: "op_no_trust",
    });
  });

  it("maps 404 to no transaction and no payments", async () => {
    const notFound = createHorizonLookup(
      "https://horizon.example",
      (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch,
    );
    expect(await notFound.getTransaction(MUXED_HASH)).toBeNull();
    expect(await notFound.getPayments(MUXED_HASH)).toEqual([]);
  });

  it("raises a status-only error for any other failure", async () => {
    const broken = createHorizonLookup(
      "https://horizon.example",
      (async () => new Response("<html>secret body</html>", { status: 502 })) as unknown as typeof fetch,
    );
    await expect(broken.getTransaction(MUXED_HASH)).rejects.toThrow("Horizon answered HTTP 502");
    await expect(broken.getTransaction(MUXED_HASH)).rejects.not.toThrow(/secret/);
  });

  it("refuses to build a URL from a malformed hash", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const horizon = createHorizonLookup("https://horizon.example", fetchImpl);
    await expect(horizon.getTransaction("../accounts")).rejects.toThrow(/malformed/);
    await expect(horizon.getPayments("../accounts")).rejects.toThrow(/malformed/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
