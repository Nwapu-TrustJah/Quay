import { afterEach, describe, expect, it, vi } from "vitest";

async function loadFlag(): Promise<boolean> {
  vi.resetModules();
  return (await import("../app/components/dashboard/config")).INVOICES_ENABLED;
}

describe("web INVOICES_ENABLED flag", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("is off when NEXT_PUBLIC_INVOICES_ENABLED is unset", async () => {
    vi.stubEnv("NEXT_PUBLIC_INVOICES_ENABLED", undefined);
    expect(await loadFlag()).toBe(false);
  });

  it('is on when NEXT_PUBLIC_INVOICES_ENABLED is "true"', async () => {
    vi.stubEnv("NEXT_PUBLIC_INVOICES_ENABLED", "true");
    expect(await loadFlag()).toBe(true);
  });
});
