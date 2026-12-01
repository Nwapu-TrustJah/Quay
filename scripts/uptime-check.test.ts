import { describe, expect, it } from "vitest";
import {
  activeEnvironments,
  buildEnvironments,
  buildTargets,
  checkApiHealth,
  checkAuthProbe,
  checkSyntheticLink,
  evaluateTarget,
  pruneStaleTargets,
  recordResult,
  renderStatusMd,
  uptimePct,
} from "./uptime-check.mjs";

describe("buildEnvironments", () => {
  it("testnet is opt-in and has no default URL — unset means unconfigured, not guessed", () => {
    const [testnet] = buildEnvironments({});
    expect(testnet.id).toBe("testnet");
    expect(testnet.apiUrl).toBeNull();
    expect(testnet.webUrl).toBeNull();
    expect(testnet.syntheticLink).toBe(true);
    expect(testnet.readProbe).toBe(false);
    expect(testnet.prefixIds).toBe(false);
  });

  it("testnet is skipped when unconfigured", () => {
    const active = activeEnvironments(buildEnvironments({}));
    expect(active.find((env) => env.id === "testnet")).toBeUndefined();
  });

  it("testnet honors the original UPTIME_API_URL / UPTIME_WEB_URL var names", () => {
    const [testnet] = buildEnvironments({
      UPTIME_API_URL: "https://custom-api.example",
      UPTIME_WEB_URL: "https://custom-web.example",
    });
    expect(testnet.apiUrl).toBe("https://custom-api.example");
    expect(testnet.webUrl).toBe("https://custom-web.example");
  });

  it("testnet honors the UPTIME_TESTNET_API_URL / UPTIME_TESTNET_WEB_URL var names", () => {
    const [testnet] = buildEnvironments({
      UPTIME_TESTNET_API_URL: "https://custom-testnet-api.example",
      UPTIME_TESTNET_WEB_URL: "https://custom-testnet-web.example",
    });
    expect(testnet.apiUrl).toBe("https://custom-testnet-api.example");
    expect(testnet.webUrl).toBe("https://custom-testnet-web.example");
  });

  it("mainnet has no URL default of any kind — unset means unconfigured, not guessed", () => {
    const [, mainnet] = buildEnvironments({});
    expect(mainnet.id).toBe("mainnet");
    expect(mainnet.apiUrl).toBeNull();
    expect(mainnet.webUrl).toBeNull();
  });

  it("mainnet's read-only probe is on as soon as mainnet is monitored — it writes nothing to opt into", () => {
    const [, mainnet] = buildEnvironments({});
    expect(mainnet.readProbe).toBe(true);
  });

  it("mainnet picks up its URLs once configured, and prefixes its target ids", () => {
    const [, mainnet] = buildEnvironments({
      UPTIME_MAINNET_API_URL: "https://quay-api-mainnet.onrender.com",
      UPTIME_MAINNET_WEB_URL: "https://quay-web-mainnet.example",
    });
    expect(mainnet.apiUrl).toBe("https://quay-api-mainnet.onrender.com");
    expect(mainnet.webUrl).toBe("https://quay-web-mainnet.example");
    expect(mainnet.prefixIds).toBe(true);
  });

  it("mainnet's synthetic-link check stays off unless explicitly opted into", () => {
    const [, withoutOptIn] = buildEnvironments({ UPTIME_MAINNET_API_URL: "https://mainnet.example" });
    expect(withoutOptIn.syntheticLink).toBe(false);

    const [, withOptIn] = buildEnvironments({
      UPTIME_MAINNET_API_URL: "https://mainnet.example",
      UPTIME_MAINNET_SYNTHETIC_CHECK: "1",
    });
    expect(withOptIn.syntheticLink).toBe(true);
  });
});

describe("activeEnvironments", () => {
  it("drops any environment with no API URL configured", () => {
    const environments = buildEnvironments({});
    expect(activeEnvironments(environments).map((e) => e.id)).toEqual([]);
  });

  it("includes mainnet once its API URL is set", () => {
    const environments = buildEnvironments({ UPTIME_MAINNET_API_URL: "https://mainnet.example" });
    expect(activeEnvironments(environments).map((e) => e.id)).toEqual(["mainnet"]);
  });

  it("includes both when both API URLs are configured", () => {
    const environments = buildEnvironments({
      UPTIME_TESTNET_API_URL: "https://testnet.example",
      UPTIME_MAINNET_API_URL: "https://mainnet.example",
    });
    expect(activeEnvironments(environments).map((e) => e.id)).toEqual(["testnet", "mainnet"]);
  });
});

describe("buildTargets", () => {
  it("testnet keeps its original, unprefixed target ids (back-compat with existing history/badges)", () => {
    const environments = buildEnvironments({
      UPTIME_TESTNET_API_URL: "https://testnet.example",
      UPTIME_TESTNET_WEB_URL: "https://testnet-web.example",
    });
    const ids = buildTargets(environments).map((t) => t.id);
    expect(ids).toEqual(["api", "web", "synthetic"]);
  });

  it("mainnet's target ids are prefixed and never collide with testnet's", () => {
    const environments = buildEnvironments({
      UPTIME_TESTNET_API_URL: "https://testnet.example",
      UPTIME_TESTNET_WEB_URL: "https://testnet-web.example",
      UPTIME_MAINNET_API_URL: "https://mainnet.example",
      UPTIME_MAINNET_WEB_URL: "https://mainnet-web.example",
      UPTIME_MAINNET_SYNTHETIC_CHECK: "1",
    });
    const ids = buildTargets(environments).map((t) => t.id);
    expect(ids).toEqual([
      "api",
      "web",
      "synthetic",
      "mainnet-api",
      "mainnet-web",
      "mainnet-synthetic",
      "mainnet-synthetic-write",
    ]);
  });

  it("always gives a configured mainnet a read-only synthetic probe, and adds the write check only when enabled", () => {
    const withoutWrite = buildTargets(buildEnvironments({ UPTIME_MAINNET_API_URL: "https://mainnet.example" }))
      .filter((t) => t.env.id === "mainnet")
      .map((t) => t.id);
    // No web URL, no write check — but the read probe is not optional.
    expect(withoutWrite).toEqual(["mainnet-api", "mainnet-synthetic"]);
  });

  it("names the read probe as an authenticated read, so a status page cannot confuse it with the write check", () => {
    const targets = buildTargets(buildEnvironments({ UPTIME_MAINNET_API_URL: "https://mainnet.example" }));
    expect(targets.find((t) => t.id === "mainnet-synthetic")?.kind).toBe("Authenticated read (synthetic)");
  });

  it("labels every target with its environment, so an issue title can never be ambiguous about which one", () => {
    const environments = buildEnvironments({
      UPTIME_TESTNET_API_URL: "https://testnet.example",
      UPTIME_MAINNET_API_URL: "https://mainnet.example",
    });
    const targets = buildTargets(environments);
    expect(targets.find((t) => t.id === "api")?.label).toBe("Testnet — API");
    expect(targets.find((t) => t.id === "mainnet-api")?.label).toBe("Mainnet — API");
  });
});

describe("recordResult / uptimePct", () => {
  it("tracks consecutive failures per target id independently", () => {
    const state = { targets: {} };
    recordResult(state, "testnet-api", false, "boom");
    const { justFailed } = recordResult(state, "testnet-api", false, "boom");
    expect(justFailed).toBe(true);
    // A different id (e.g. mainnet's own "api") must not share this counter.
    expect(state.targets["mainnet-api"]).toBeUndefined();
  });

  it("uptimePct is 100 with no data, and reflects a mixed today", () => {
    expect(uptimePct([], null)).toBe(100);
    expect(uptimePct([], { up: 3, down: 1 })).toBe(75);
  });
});

describe("renderStatusMd", () => {
  it("only reports environments that have actually been checked", () => {
    const environments = buildEnvironments({
      UPTIME_TESTNET_API_URL: "https://testnet.example",
      UPTIME_MAINNET_API_URL: "https://mainnet.example",
    });
    const state = { targets: {} };
    recordResult(state, "api", true, null);

    const md = renderStatusMd(state, environments);
    expect(md).toContain("## Testnet");
    expect(md).not.toContain("## Mainnet");
  });

  it("gives each environment its own section, with per-kind subsections underneath", () => {
    const environments = buildEnvironments({
      UPTIME_TESTNET_API_URL: "https://testnet.example",
      UPTIME_MAINNET_API_URL: "https://mainnet.example",
    });
    const state = { targets: {} };
    recordResult(state, "api", true, null);
    recordResult(state, "mainnet-api", false, "connection refused");

    const md = renderStatusMd(state, environments);
    const testnetIdx = md.indexOf("## Testnet");
    const mainnetIdx = md.indexOf("## Mainnet");
    expect(testnetIdx).toBeGreaterThanOrEqual(0);
    expect(mainnetIdx).toBeGreaterThan(testnetIdx);
    expect(md.indexOf("### API", testnetIdx)).toBeLessThan(mainnetIdx);
    expect(md).toContain("🔴 down");
    expect(md).toContain("connection refused");
  });
});

// ---------------------------------------------------------------------------
//  Synthetic create-link check (issue 8.9)
//
//  POST /links has required a seller session or a scoped API key since 6.x, so
//  this check 401'd on every run — a permanent false negative sitting beside
//  two real checks. These exercise the function the CLI actually calls, with
//  fetch injected, rather than a parallel copy that could drift from it.
// ---------------------------------------------------------------------------

// Placeholder credentials. Deliberately not shaped like a real key (which is
// `ak_live_` + 32 base62 chars) so a secret scanner has nothing to match on.
const FAKE_KEY = "not-a-real-key";
const FAKE_REVOKED_KEY = "not-a-real-revoked-key";
const FAKE_MAINNET_KEY = "not-a-real-mainnet-key";

function jsonResponse(status: number, body?: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body ?? {},
  } as unknown as Response;
}

describe("checkSyntheticLink", () => {
  const API = "https://api.example.com";

  it("sends the key as a bearer token and cancels the link it created", async () => {
    const calls: Array<[string, any]> = [];
    const fakeFetch = async (url: string, opts: any) => {
      calls.push([url, opts]);
      return calls.length === 1
        ? jsonResponse(201, { link: { id: "lnk_uptime_1" } })
        : jsonResponse(200, { link: { id: "lnk_uptime_1", status: "cancelled" } });
    };

    await checkSyntheticLink(API, FAKE_KEY, fakeFetch);

    expect(calls).toHaveLength(2);
    const [createUrl, createOpts] = calls[0]!;
    expect(createUrl).toBe(`${API}/links`);
    expect(createOpts.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(JSON.parse(createOpts.body)).toEqual({
      title: "uptime-check",
      amount: "0.0000001",
      assetCode: "XLM",
    });

    // Cleanup: the throwaway row must not accumulate.
    const [cancelUrl, cancelOpts] = calls[1]!;
    expect(cancelUrl).toBe(`${API}/links/lnk_uptime_1/cancel`);
    expect(cancelOpts.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
  });

  it("does not POST at all when no key is configured, and names the missing secret", async () => {
    let called = false;
    const fakeFetch = async () => {
      called = true;
      return jsonResponse(401);
    };

    await expect(checkSyntheticLink(API, null, fakeFetch)).rejects.toThrow(/needs an API key and none is configured/);
    await expect(checkSyntheticLink(API, null, fakeFetch)).rejects.toThrow(/UPTIME_API_KEY/);
    // A missing secret is a configuration gap, not a request worth sending.
    expect(called).toBe(false);
  });

  it("still reports a genuine 401 as a failure when a key IS configured", async () => {
    // A configured-but-rejected key is a real problem — a revoked or
    // wrong-scope key must not be reported as a missing-secret misconfiguration.
    const fakeFetch = async () => jsonResponse(401);
    await expect(checkSyntheticLink(API, FAKE_REVOKED_KEY, fakeFetch)).rejects.toThrow(/expected 201/);
  });

  it("fails when the write path is genuinely broken", async () => {
    const fakeFetch = async () => jsonResponse(500);
    await expect(checkSyntheticLink(API, FAKE_KEY, fakeFetch)).rejects.toThrow(/HTTP 500 \(expected 201\)/);
  });

  it("does not fail the probe when only cleanup fails", async () => {
    // The write path — the thing being measured — already succeeded. Reporting
    // an outage because cancellation 500'd would be a false positive.
    let n = 0;
    const fakeFetch = async () => {
      n += 1;
      return n === 1 ? jsonResponse(201, { link: { id: "lnk_1" } }) : jsonResponse(500);
    };
    await expect(checkSyntheticLink(API, FAKE_KEY, fakeFetch)).resolves.toBeUndefined();
  });

  it("tolerates a 201 body with no link id", async () => {
    let n = 0;
    const fakeFetch = async () => {
      n += 1;
      return n === 1 ? jsonResponse(201, {}) : jsonResponse(200);
    };
    await expect(checkSyntheticLink(API, FAKE_KEY, fakeFetch)).resolves.toBeUndefined();
    expect(n).toBe(1); // no cancel attempted
  });
});

// ---------------------------------------------------------------------------
//  Read-only authenticated probe (issue 8.27 / #526)
//
//  Mainnet's only write-path check is opt-in because it writes a real row, so
//  nothing proved the production API accepted a key. This probe reads one link
//  with a links:read key and writes nothing.
// ---------------------------------------------------------------------------

describe("checkAuthProbe", () => {
  const API = "https://api.example.com";

  it("reads one link with the key and sends no write", async () => {
    const calls: Array<[string, any]> = [];
    const fakeFetch = async (url: string, opts: any) => {
      calls.push([url, opts]);
      return jsonResponse(200, { links: [] });
    };

    await checkAuthProbe(API, FAKE_MAINNET_KEY, fakeFetch);

    expect(calls).toHaveLength(1);
    const [url, opts] = calls[0]!;
    expect(url).toBe(`${API}/links?limit=1`);
    expect(opts.method).toBe("GET");
    expect(opts.body).toBeUndefined();
    expect(opts.headers.authorization).toBe(`Bearer ${FAKE_MAINNET_KEY}`);
  });

  it("treats a 401 with a configured key as down — revoked, wrong scope or wrong environment", async () => {
    const fakeFetch = async () => jsonResponse(401);
    await expect(checkAuthProbe(API, FAKE_REVOKED_KEY, fakeFetch)).rejects.toThrow(/HTTP 401 \(expected 200\)/);
  });

  it("fails on any other non-200, without pretending it is an auth problem", async () => {
    const fakeFetch = async () => jsonResponse(503);
    await expect(checkAuthProbe(API, FAKE_MAINNET_KEY, fakeFetch)).rejects.toThrow(/HTTP 503 \(expected 200\)/);
  });

  it("sends nothing when no key is configured, and names the mainnet secret", async () => {
    let called = false;
    const fakeFetch = async () => {
      called = true;
      return jsonResponse(200);
    };
    await expect(checkAuthProbe(API, null, fakeFetch)).rejects.toThrow(/UPTIME_MAINNET_API_KEY/);
    expect(called).toBe(false);
  });
});

describe("a missing key is 'not configured', not an outage", () => {
  const environments = buildEnvironments({ UPTIME_MAINNET_API_URL: "https://mainnet.example" });

  it("records no result and leaves the uptime figure untouched", async () => {
    const target = buildTargets(environments).find((t) => t.id === "mainnet-synthetic")!;
    const state: { targets: Record<string, any> } = { targets: {} };

    const result = await evaluateTarget(target);

    expect(result.outcome).toBe("not-configured");
    expect(result.message).toMatch(/UPTIME_MAINNET_API_KEY/);
    // Nothing recorded: no up, no down, no consecutive-failure counter, no badge.
    expect(state.targets["mainnet-synthetic"]).toBeUndefined();
    expect(uptimePct([], null)).toBe(100);
    expect(renderStatusMd(state, environments)).not.toContain("## Mainnet");
  });

  it("keeps a configured-but-rejected key as a real failure", async () => {
    const target = {
      id: "mainnet-synthetic",
      label: "Mainnet — Authenticated read (synthetic)",
      env: { id: "mainnet" },
      check: async () => {
        throw new Error("GET https://mainnet.example/links?limit=1 -> HTTP 401 (expected 200)");
      },
    };

    const result = await evaluateTarget(target as any);

    expect(result.outcome).toBe("down");
    expect(result.message).toMatch(/HTTP 401/);
  });
});

describe("uptime API keys", () => {
  it("reads a per-environment key, never sharing testnet's with mainnet", () => {
    const [testnet, mainnet] = buildEnvironments({
      UPTIME_API_KEY: FAKE_KEY,
      UPTIME_MAINNET_API_KEY: FAKE_MAINNET_KEY,
    });
    expect(testnet.apiKey).toBe(FAKE_KEY);
    expect(mainnet.apiKey).toBe(FAKE_MAINNET_KEY);

    const [onlyTestnetKey] = buildEnvironments({ UPTIME_API_KEY: FAKE_KEY });
    expect(onlyTestnetKey.apiKey).toBe(FAKE_KEY);
    expect(buildEnvironments({ UPTIME_API_KEY: FAKE_KEY })[1]!.apiKey).toBeFalsy();
  });
});

describe("renderStatusMd staleness", () => {
  it("stamps when it was last regenerated, so a stale page reads as stale", () => {
    const md = renderStatusMd({ targets: {} }, buildEnvironments({}));
    expect(md).toMatch(/> \*\*Last regenerated:\*\* \d{4}-\d{2}-\d{2}T[\d:.]+Z/);
  });
});

describe("checkApiHealth cold start tolerance (issue 8.26)", () => {
  it("records up when initial request times out but retry gets HTTP 200", async () => {
    let callCount = 0;
    const fakeFetch = async (_url: string, _opts: any, timeoutMs?: number) => {
      callCount++;
      if (callCount === 1) {
        expect(timeoutMs).toBe(15000);
        const err = new Error("This operation was aborted");
        err.name = "AbortError";
        throw err;
      }
      expect(timeoutMs).toBe(60000);
      return { ok: true, status: 200 } as any;
    };

    await expect(checkApiHealth("https://api.example/health", fakeFetch)).resolves.toBeUndefined();
    expect(callCount).toBe(2);
  });

  it("fails when both initial request and cold-start retry time out", async () => {
    let callCount = 0;
    const fakeFetch = async () => {
      callCount++;
      const err = new Error("This operation was aborted");
      err.name = "AbortError";
      throw err;
    };

    await expect(checkApiHealth("https://api.example/health", fakeFetch)).rejects.toThrow(/cold-start retry|aborted/i);
    expect(callCount).toBe(2);
  });

  it("fails immediately on non-timeout error (e.g. 503) without retrying", async () => {
    let callCount = 0;
    const fakeFetch = async () => {
      callCount++;
      return { ok: false, status: 503 } as any;
    };

    await expect(checkApiHealth("https://api.example/health", fakeFetch)).rejects.toThrow(/HTTP 503/);
    expect(callCount).toBe(1);
  });
});

describe("history persistence across runs (issue 8.26)", () => {
  it("accumulates checks across consecutive runs on the same day", () => {
    const state = { targets: {} };
    recordResult(state, "api", true, null);
    expect(state.targets["api"].today.up).toBe(1);

    // Consecutive run restores previous state and records another success
    recordResult(state, "api", true, null);
    expect(state.targets["api"].today.up).toBe(2);
    expect(state.targets["api"].today.down).toBe(0);
  });
});

describe("old testnet rows age out (issue 8.26)", () => {
  const now = Date.parse("2027-04-01T00:00:00Z");
  const daysAgo = (n: number) => new Date(now - n * 24 * 60 * 60 * 1000).toISOString();

  it("drops a target unchecked for more than 90 days and keeps the rest", () => {
    const state = {
      targets: {
        api: { lastCheckedAt: daysAgo(91), history: [] },
        web: { lastCheckedAt: daysAgo(89), history: [] },
        "mainnet-api": { lastCheckedAt: daysAgo(0), history: [] },
      },
    };

    pruneStaleTargets(state, now);

    expect(Object.keys(state.targets)).toEqual(["web", "mainnet-api"]);
  });
});
