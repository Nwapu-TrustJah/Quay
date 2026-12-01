import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createHorizonLookup, resultCodeFromXdr } from "../src/horizon-lookup";

// Responses recorded from public testnet Horizon (see fixtures/README.md), so
// the field mapping is checked against what Horizon sends, not against what we
// expect it to send.

function fixture(name: string): any {
  return JSON.parse(readFileSync(new URL(`./fixtures/horizon-${name}.json`, import.meta.url), "utf8"));
}

/** Serves one recorded transaction and its payments. */
function lookupFor(name: string) {
  const fetchImpl = vi.fn(async (url: string | URL) =>
    Response.json(fixture(String(url).includes("/payments") ? `${name}-payments` : `${name}-tx`)),
  ) as unknown as typeof fetch;
  return { horizon: createHorizonLookup("https://horizon.example/", fetchImpl), fetchImpl, hash: fixture(`${name}-tx`).hash };
}

describe("createHorizonLookup (issue #538), against recorded testnet responses", () => {
  it("reads a muxed payment: `to` is the G-address, with the M-address and id beside it", async () => {
    const { horizon, fetchImpl, hash } = lookupFor("muxed");

    expect(await horizon.getTransaction(hash)).toEqual({
      successful: true,
      memoType: null,
      memo: null,
      resultCode: null,
    });
    expect(await horizon.getPayments(hash)).toEqual([
      {
        from: "GAUQYKKRUIDH4MMW562Z2NCGSG4YP7DWZQ367OV4HMTO5MHBP4ZDOLI7",
        to: "GAI6RTDRFHNIJ2UQQNS4H4HLE2JRDATZHEY5A5OSL2YP3VHDBS7NV774",
        toMuxed: "MAI6RTDRFHNIJ2UQQNS4H4HLE2JRDATZHEY5A5OSL2YP3VHDBS7NUAAAAAADVKEH64CHM",
        toMuxedId: "984123383",
        amount: "1565.9500000",
        asset: { code: "USDC", issuer: "GCZC3VUBR5SJSBTC5LNOBCL6YXEHORPVN3NWYT4MSBTJJ25VYM2X66YU" },
      },
    ]);
    expect(fetchImpl).toHaveBeenCalledWith(`https://horizon.example/transactions/${hash}`, expect.anything());
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://horizon.example/transactions/${hash}/payments?limit=200`,
      expect.anything(),
    );
  });

  it("passes a hash memo on in base64, as Horizon writes it, and reads a native payment", async () => {
    const { horizon, hash } = lookupFor("hash");
    expect(await horizon.getTransaction(hash)).toMatchObject({
      memoType: "hash",
      memo: "pba33Wx+DCmvaBDBg4kYx1wF8bHgF9IoE+CvnBrsrp0=",
    });
    expect((await horizon.getPayments(hash))[0]?.asset).toEqual({ code: "XLM", issuer: null });
  });

  it("reads an id memo and a text memo with its bytes", async () => {
    const id = lookupFor("id");
    expect(await id.horizon.getTransaction(id.hash)).toMatchObject({ memoType: "id", memo: "581721079558581551" });
    const text = lookupFor("text");
    expect(await text.horizon.getTransaction(text.hash)).toMatchObject({ memoType: "text", memo: "X", memoBytes: "WA==" });
  });

  it("decodes a failed transaction's result code from result_xdr", async () => {
    const { horizon, hash } = lookupFor("failed");
    expect(fixture("failed-tx")).not.toHaveProperty("result_code");

    expect(await horizon.getTransaction(hash)).toMatchObject({ successful: false, resultCode: "op_no_destination" });
  });

  it("answers null, not a guess, for XDR it cannot read", () => {
    expect(resultCodeFromXdr("not xdr")).toBeNull();
    expect(resultCodeFromXdr(fixture("text-tx").result_xdr)).toBeNull();
  });

  it("reads how far Horizon has ingested", async () => {
    const horizon = createHorizonLookup(
      "https://horizon.example",
      (async () => Response.json(fixture("latest-ledger"))) as unknown as typeof fetch,
    );
    expect(await horizon.latestLedgerClosedAt()).toBe(Date.parse("2026-12-01T13:08:41Z"));
  });

  it("maps 404 to no transaction and no payments", async () => {
    const notFound = createHorizonLookup(
      "https://horizon.example",
      (async () => Response.json(fixture("missing-tx"), { status: 404 })) as unknown as typeof fetch,
    );
    expect(await notFound.getTransaction("f".repeat(64))).toBeNull();
    expect(await notFound.getPayments("f".repeat(64))).toEqual([]);
  });

  it("raises a status-only error for any other failure", async () => {
    const broken = createHorizonLookup(
      "https://horizon.example",
      (async () => new Response("<html>secret body</html>", { status: 502 })) as unknown as typeof fetch,
    );
    await expect(broken.getTransaction("f".repeat(64))).rejects.toThrow("Horizon answered HTTP 502");
    await expect(broken.getTransaction("f".repeat(64))).rejects.not.toThrow(/secret/);
    await expect(broken.latestLedgerClosedAt()).rejects.toThrow("Horizon answered HTTP 502");
  });

  it("refuses to build a URL from a malformed hash", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const horizon = createHorizonLookup("https://horizon.example", fetchImpl);
    await expect(horizon.getTransaction("../accounts")).rejects.toThrow(/malformed/);
    await expect(horizon.getPayments("../accounts")).rejects.toThrow(/malformed/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
