import { test, expect, request as playwrightRequest, type Page } from "@playwright/test";
import { LOCAL_API_URL } from "../urls";

/**
 * The widget's iframe is at most 440x680 (issue 5.49). The asset choice from
 * 5.47 appears inside it after the wallet connects, and the pay button has to
 * stay on screen without scrolling. Only a real browser can say whether it
 * does.
 *
 * What is stubbed: the wallet (the Freighter extension's message protocol) and,
 * in the browser only, the path-payment flag and quotes. Nothing is signed.
 */

const VIEWPORT = { width: 440, height: 680 };
const BUYER = "GB4UZMDW2P4WITZ3DFPFIU6B7NRHBDDP5UQ2BUENI3LJQOX2YC2U7FJB";
const EURC_ISSUER = "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2";

test.use({ viewport: VIEWPORT });
// The first visit compiles the wallet kit under `next dev`; the default 60 s is
// tight on a cold runner.
test.describe.configure({ timeout: 150_000 });

async function stubFreighter(page: Page) {
  await page.addInitScript((address) => {
    window.addEventListener("message", (event) => {
      const data = event.data as { source?: string; messageId?: number } | null;
      if (data?.source !== "FREIGHTER_EXTERNAL_MSG_REQUEST") return;
      window.postMessage(
        {
          source: "FREIGHTER_EXTERNAL_MSG_RESPONSE",
          messagedId: data.messageId,
          isConnected: true,
          publicKey: address,
          networkDetails: {
            network: "TESTNET",
            networkUrl: "https://horizon-testnet.stellar.org",
            networkPassphrase: "Test SDF Network ; September 2015",
          },
        },
        window.location.origin,
      );
    });
  }, BUYER);
}

/** Turns path payments on for this page and serves two quotes. */
async function stubPathPayments(page: Page, linkId: string) {
  const asked: string[] = [];
  await page.route(`${LOCAL_API_URL}/links/${linkId}`, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...body, pay: { pathPayments: true, maxSlippageBps: 100 } } });
  });
  await page.route(`${LOCAL_API_URL}/links/${linkId}/pay-options**`, async (route) => {
    asked.push(route.request().url());
    const quotedAt = Date.now();
    const quote = { path: [], quotedAt, expiresAt: quotedAt + 120_000 };
    await route.fulfill({
      headers: {
        "access-control-allow-origin": route.request().headers()["origin"] ?? "*",
        "access-control-allow-credentials": "true",
      },
      json: {
        linkAsset: { code: "USDC", issuer: null },
        amount: "12.7500000",
        options: [
          { ...quote, sourceAsset: { code: "XLM", issuer: null }, sourceAmount: "124.1234567", sendMax: "125.3646913" },
          { ...quote, sourceAsset: { code: "EURC", issuer: EURC_ISSUER }, sourceAmount: "11.8234567", sendMax: "11.9416913" },
        ],
      },
    });
  });
  return asked;
}

async function createLink(): Promise<string> {
  const api = await playwrightRequest.newContext({ baseURL: LOCAL_API_URL });
  const minted = await api.post("/__test__/session", { data: {} });
  const { token } = (await minted.json()) as { token: string };
  const created = await api.post("/links", {
    headers: { authorization: `Bearer ${token}` },
    data: { title: "Embed layout order", amount: "12.75", assetCode: "USDC", expiresInMinutes: 30 },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { link } = (await created.json()) as { link: { id: string } };
  await api.dispose();
  return link.id;
}

async function connect(page: Page) {
  await page.getByRole("button", { name: "Pay with wallet" }).click();
  // Stellar Wallets Kit draws the picker before it starts listening for the
  // choice (it re-checks every wallet in between, up to a second), so an early
  // click is dropped. Click until the picker closes.
  const freighter = page.getByText("Freighter", { exact: true });
  await expect(freighter).toBeVisible({ timeout: 40_000 });
  await expect(async () => {
    if (await freighter.isVisible()) await freighter.click({ timeout: 2_000 });
    await expect(freighter).toBeHidden({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

test("the default embed shows the asset choice and the pay button without scrolling", async ({ page }) => {
  const linkId = await createLink();
  await stubFreighter(page);
  await stubPathPayments(page, linkId);

  await page.goto(`/pay/${linkId}?embed=true`);
  await connect(page);

  const choice = page.locator("fieldset.pay-choice");
  await expect(choice).toBeVisible({ timeout: 20_000 });
  await choice.getByRole("radio").nth(1).check();

  await expect(choice).toBeInViewport({ ratio: 1 });
  const payButton = page.getByRole("button", { name: "Pay with XLM" });
  await expect(payButton).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  const box = (await payButton.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(VIEWPORT.height);

  // One line of countdown text, not two.
  const countdown = (await choice.locator(".pay-choice__countdown").boundingBox())!;
  expect(countdown.height).toBeLessThan(22);
});

test("pay=link-asset never asks for other assets", async ({ page }) => {
  const linkId = await createLink();
  await stubFreighter(page);
  const asked = await stubPathPayments(page, linkId);
  // Without the choice the button goes straight on to build the payment; this
  // suite has no network, so Horizon is cut off and the build stops there.
  await page.route("https://horizon-testnet.stellar.org/**", (route) => route.abort());

  await page.goto(`/pay/${linkId}?embed=true&pay=link-asset`);
  await connect(page);

  // `.err` and not role=alert: Next's route announcer also carries that role.
  await expect(page.locator(".wallet-pay .err")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("fieldset.pay-choice")).toHaveCount(0);
  expect(asked).toEqual([]);
});
