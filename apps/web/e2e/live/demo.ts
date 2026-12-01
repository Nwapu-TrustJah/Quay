import type { APIResponse } from "@playwright/test";

/**
 * The demo routes exist on testnet only: a mainnet API answers them with this
 * 403. The default live target is mainnet (issue 8.26), so the demo checkout
 * tests skip there. Any other failure still fails.
 */
export async function isDemoUnavailable(res: APIResponse): Promise<boolean> {
  return res.status() === 403 && (await res.text()).includes("only available on testnet");
}
