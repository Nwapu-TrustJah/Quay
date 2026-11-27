import { readFileSync, existsSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseQuoteTtlMs, parseSourceAssets } from "./path-payments";

// Minimal dependency-free .env loader. Walks up from this file and the cwd,
// loading the first .env it finds without overwriting already-set vars.
function loadEnvFiles(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), ".env"),
    resolve(process.cwd(), "../../.env"),
    resolve(here, "../../../.env"),
    resolve(here, "../../../../.env"),
  ];
  for (const path of candidates) {
    if (!existsSync(path) || !statSync(path).isFile()) continue;
    const text = readFileSync(path, "utf8");
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
    break;
  }
}

loadEnvFiles();

/**
 * Numeric env var with a default.
 *
 * `Number(process.env.X ?? "6000")` — the pattern this replaces — is wrong in
 * two ways that only bite in production. An empty value (a variable declared
 * but left blank in a hosting dashboard, which is easy to do and looks unset)
 * satisfies `??`, so `Number("")` yields 0: TRUST_PROXY_HOPS silently stopped
 * trusting the proxy, which collapses every client into one rate-limit bucket
 * keyed on the edge IP. A typo yields NaN, and `setInterval(NaN)` is not a slow
 * poll — it is a tight loop against Horizon.
 *
 * Both are rejected here, loudly, at boot.
 */
function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`${name} must be a number, got "${raw}"`);
  }
  return n;
}

// PATH_PAYMENTS_MAX_SLIPPAGE_BPS (issue 8.30): an integer 0-1000, default 100.
// Anything else refuses to boot, like OFFRAMP, rather than silently quoting
// buyers a sendMax nobody chose.
function pathPaymentsMaxSlippageBps(): number {
  const raw = process.env.PATH_PAYMENTS_MAX_SLIPPAGE_BPS;
  if (raw === undefined || raw.trim() === "") return 100;
  const n = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || !Number.isInteger(n) || n < 0 || n > 1000) {
    throw new Error(`PATH_PAYMENTS_MAX_SLIPPAGE_BPS must be an integer from 0 to 1000, got "${raw}"`);
  }
  return n;
}

function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`Missing required env var: ${name}`);
  return v;
}

export type StellarNetwork = "testnet" | "public";

const network = (process.env.STELLAR_NETWORK ?? "testnet") as StellarNetwork;
if (network !== "testnet" && network !== "public") {
  throw new Error(`STELLAR_NETWORK must be "testnet" or "public", got "${network}"`);
}

const watchMode = (process.env.WATCH_MODE ?? "poll") as "poll" | "stream";
if (watchMode !== "poll" && watchMode !== "stream") {
  throw new Error(`WATCH_MODE must be "poll" or "stream", got "${watchMode}"`);
}

// "memo" (default): correlation via MEMO_TEXT. "muxed": SEP-23 M-address, no
// memo needed — survives wallets that drop/mangle memos. Some older wallets
// refuse M... destinations, so this stays opt-in until measured in practice.
const correlation = (process.env.CORRELATION ?? "memo") as "memo" | "muxed";
if (correlation !== "memo" && correlation !== "muxed") {
  throw new Error(`CORRELATION must be "memo" or "muxed", got "${correlation}"`);
}

// Off-ramp adapter:
//   "mock"       — default, offline-safe simulation. Settles itself. No anchor.
//   "testanchor" — real SEP-10/12/38/6 flow against https://testanchor.stellar.org.
//   "anchor"     — the same SEP-6 adapter pointed at an operator-supplied
//                  production anchor via ANCHOR_URL / ANCHOR_HOME_DOMAIN.
//   "none"       — no cash-out leg at all. Payments settle directly to the
//                  seller's wallet and the seller moves their own funds.
// See packages/offramp/src/testanchor.ts — one adapter, three configurations —
// and packages/offramp/src/disabled.ts for "none".
export type OffRampKind = "mock" | "testanchor" | "anchor" | "none";
const OFFRAMP_KINDS: readonly OffRampKind[] = ["mock", "testanchor", "anchor", "none"];
const offramp = (process.env.OFFRAMP ?? "mock") as OffRampKind;
if (!OFFRAMP_KINDS.includes(offramp)) {
  throw new Error(
    `OFFRAMP must be one of ${OFFRAMP_KINDS.map((k) => `"${k}"`).join(", ")}, got "${offramp}"`,
  );
}

// Which protocol carries a withdrawal (issue 3.19): "auto" reads the anchor's
// SEP-1 declaration (SEP-6 when both are declared, else SEP-24); "sep6" and
// "sep24" force one and fail at first use if the anchor does not declare it.
// Ignored for "mock" and "none".
export type OffRampProtocol = "auto" | "sep6" | "sep24";
const OFFRAMP_PROTOCOLS: readonly OffRampProtocol[] = ["auto", "sep6", "sep24"];
const offrampProtocol = (process.env.OFFRAMP_PROTOCOL?.trim() || "auto") as OffRampProtocol;
if (!OFFRAMP_PROTOCOLS.includes(offrampProtocol)) {
  throw new Error(
    `OFFRAMP_PROTOCOL must be one of ${OFFRAMP_PROTOCOLS.map((k) => `"${k}"`).join(", ")}, got "${offrampProtocol}"`,
  );
}

function parseInvoicesEnabled(net: StellarNetwork): boolean {
  const raw = process.env.INVOICES_ENABLED;
  if (raw === undefined || raw === "") {
    return net !== "public";
  }
  if (raw !== "true" && raw !== "false") {
    throw new Error(`INVOICES_ENABLED must be "true" or "false", got "${raw}"`);
  }
  return raw === "true";
}
const invoicesEnabled = parseInvoicesEnabled(network);

// ---------------------------------------------------------------------------
// Mainnet guardrails.
// ---------------------------------------------------------------------------
// Every check below is a thing that is merely awkward on testnet and is a
// money incident on pubnet. They run at module load so a misconfigured
// deployment cannot boot green and start taking real payments — a process that
// refuses to start is loud; one that silently settles into a sandbox anchor is
// not. Nothing here is reachable when STELLAR_NETWORK=testnet.
if (network === "public") {
  if (process.env.DEFAULT_SELLER_SECRET) {
    throw new Error(
      "DEFAULT_SELLER_SECRET is set on the public network. Quay never signs for a seller; " +
        "each seller's wallet signs its own anchor login and withdrawals. Remove it from " +
        "this deployment's environment.",
    );
  }
  // "anchor" and "none" are the two valid pubnet settings. "none" is in fact
  // the safest configuration this service has: with no cash-out leg there is
  // no anchor to trust, no SEP-12 PII to hold, and no seller secret key on the
  // server at all — see packages/offramp/src/disabled.ts.
  if (offramp === "mock") {
    throw new Error(
      "OFFRAMP=mock on public network: the mock anchor fakes settlement after 8s " +
        "and pays out nothing. Sellers would see completed cash-outs against real " +
        'funds that never left. Set OFFRAMP=anchor with a production anchor.',
    );
  }
  if (offramp === "testanchor") {
    throw new Error(
      "OFFRAMP=testanchor on public network: https://testanchor.stellar.org is the " +
        "SDF testnet sandbox and does not settle real money. Set OFFRAMP=anchor and " +
        "point ANCHOR_URL / ANCHOR_HOME_DOMAIN at a production anchor.",
    );
  }
}

// A production anchor is operator-supplied — there is no sane default, and
// defaulting would silently mean "the testnet sandbox".
const anchorUrl =
  offramp === "anchor" ? req("ANCHOR_URL") : process.env.ANCHOR_URL || undefined;
const anchorHomeDomain =
  offramp === "anchor" ? req("ANCHOR_HOME_DOMAIN") : process.env.ANCHOR_HOME_DOMAIN || undefined;
if (anchorUrl && !/^https:\/\//.test(anchorUrl) && network === "public") {
  throw new Error(`ANCHOR_URL must be https:// on public network, got "${anchorUrl}"`);
}

// SEP-12 customer `type` (issue 3.15). Anchors that key their KYC requirements
// on a customer type need it on every GET/PUT /customer; unset sends none.
function kycTypeFromEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(value)) {
    throw new Error(`${name} must be 1-64 characters of letters, digits and _ . : - (got "${value}")`);
  }
  return value;
}
const anchorKycType = kycTypeFromEnv("ANCHOR_KYC_TYPE");
const anchorKycTypeOrganization = kycTypeFromEnv("ANCHOR_KYC_TYPE_ORGANIZATION");

/**
 * The domain this service identifies as in SEP-10 challenges and in
 * `/.well-known/stellar.toml`.
 *
 * Order matters:
 *
 *  1. `HOME_DOMAIN`, when the deployment sits behind a domain of its own — a
 *     custom domain or a proxy. Then the host the platform knows about and the
 *     host wallets fetch the TOML from are genuinely different, and only the
 *     operator can say which is which.
 *  2. The hosting platform's own answer. Render injects
 *     `RENDER_EXTERNAL_HOSTNAME`; there is no reason to make someone retype a
 *     value the platform already knows, and every reason not to — an unset
 *     variable silently produced `WEB_AUTH_ENDPOINT="https://localhost:8787/auth"`
 *     on a live deploy, which breaks wallet login while everything reports
 *     healthy.
 *  3. localhost, for local development.
 */
function resolveHomeDomain(): string {
  const explicit = process.env.HOME_DOMAIN?.trim();
  if (explicit) return explicit;

  // Render sets this on every service. Other platforms expose an equivalent;
  // add them here rather than pushing the problem back onto the operator.
  const platform = process.env.RENDER_EXTERNAL_HOSTNAME?.trim();
  if (platform) return platform;

  return `localhost:${num("API_PORT", 8787)}`;
}

export const env = {
  network,
  // JSON-line log verbosity. trace|debug|info|warn|error|fatal, default "info".
  logLevel: process.env.LOG_LEVEL || "info",
  horizonUrl: process.env.HORIZON_URL || undefined,
  // Optional standby Horizon endpoint. The watcher switches to it after
  // several consecutive failures on the primary, and back on recovery.
  horizonUrlFallback: process.env.HORIZON_URL_FALLBACK || undefined,
  // Consecutive Horizon failures (after retries) before /health reports
  // degraded and (if HORIZON_URL_FALLBACK is set) the watcher switches to it.
  horizonDegradedThreshold: num("HORIZON_DEGRADED_THRESHOLD", 3),
  usdcIssuer:
    network === "public"
      ? req("USDC_ISSUER_PUBLIC")
      : req("USDC_ISSUER_TESTNET", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"),
  databaseUrl: process.env.DATABASE_URL || "file:./local.db",
  // Turso auth token. Unused for local file: URLs.
  databaseAuthToken: process.env.DATABASE_AUTH_TOKEN || undefined,
  apiPort: num("API_PORT", 8787),
  pollMs: num("WATCH_POLL_MS", 6000),
  // Per-account Horizon page size and the max pages drained per account per
  // tick before the rest waits for the next poll (issue 2.2). Raising
  // WATCH_MAX_PAGES_PER_TICK trades tick latency for backlog-drain speed;
  // if it's routinely maxed out, that's the signal to move to a streaming
  // watcher (issue 2.1), not to keep raising this.
  watchPageLimit: num("WATCH_PAGE_LIMIT", 200),
  watchMaxPagesPerTick: num("WATCH_MAX_PAGES_PER_TICK", 10),
  // "poll" (default, restart-safe MVP behavior) or "stream" (Horizon SSE,
  // opt-in until proven). See packages/stellar/src/streaming-horizon-watcher.ts.
  watchMode,
  correlation,
  corsOrigins: (process.env.CORS_ORIGINS ?? "http://localhost:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  // Fixed-window rate limit per client IP. Set RATE_LIMIT_MAX=0 to disable.
  rateLimitWindowMs: num("RATE_LIMIT_WINDOW_MS", 60000),
  rateLimitMax: num("RATE_LIMIT_MAX", 120),
  // Tighter buckets for expensive routes (link creation, cash-out).
  rateLimitStrictWindowMs: num("RATE_LIMIT_STRICT_WINDOW_MS", 60000),
  rateLimitStrictMax: num("RATE_LIMIT_STRICT_MAX", 20),
  // Number of trusted reverse-proxy hops in front of this instance. Determines
  // which x-forwarded-for entry (from the right) is treated as the real client IP.
  // Default 1 in production (Render's own edge proxy), 0 locally where nothing
  // sits in front of the API and the header (if present at all) is untrusted.
  trustProxyHops: num("TRUST_PROXY_HOPS", network === "public" ? 1 : 0),
  // When set, rate-limit counters are shared across instances via Redis instead
  // of an in-process Map.
  redisUrl: process.env.REDIS_URL || undefined,
  // Explicit operator acknowledgement that this deployment runs exactly ONE
  // instance. Required on the public network when REDIS_URL is unset, because
  // both the rate limiter and the SEP-10 single-use challenge claim are
  // per-process without it — see the guard in services/container.ts.
  singleInstance: (process.env.SINGLE_INSTANCE ?? "false") === "true",
  // Seller wallet that receives funds. If unset on testnet, the app generates a
  // throwaway keypair on first boot and prints it. Optional on public network:
  // sellers sign in with their own wallet.
  defaultSellerWallet: process.env.DEFAULT_SELLER_WALLET || undefined,
  defaultSellerName: process.env.DEFAULT_SELLER_NAME || "Demo Seller",
  offramp,
  // Base URL and SEP-10 home domain of the anchor. Required for OFFRAMP=anchor;
  // for OFFRAMP=testanchor these stay undefined and the adapter's own testnet
  // defaults apply.
  anchorUrl,
  anchorHomeDomain,
  // Preferred SEP-6 withdrawal type (e.g. "bank_account"). Unset means "read
  // /sep6/info and use the only enabled type, or refuse if there are several".
  offrampType: process.env.OFFRAMP_TYPE || undefined,
  offrampProtocol,
  // SEP-12 customer type, a different concept from OFFRAMP_TYPE above.
  anchorKycType,
  anchorKycTypeOrganization,
  // FX rate source for anchors with no ANCHOR_QUOTE_SERVER (issue 3.22). Real
  // anchors mostly do not implement SEP-38, so this is what makes them quotable
  // at all. Unset = only SEP-38 is used, and an anchor without one refuses to
  // quote rather than inventing a rate.
  offrampRateSource: process.env.OFFRAMP_RATE_SOURCE || undefined,
  // `static` parameters. TARGET units per 1 source unit (issue 5.21's
  // direction), plus the moment the operator refreshed it — mandatory, and
  // enforced by StaticRateSource, which refuses an expired rate.
  offrampRate: process.env.OFFRAMP_RATE || undefined,
  offrampRateExpiresAt: process.env.OFFRAMP_RATE_EXPIRES_AT || undefined,
  // `http` parameters. https only, SSRF-guarded at boot.
  offrampRateUrl: process.env.OFFRAMP_RATE_URL || undefined,
  offrampRateJsonPath: process.env.OFFRAMP_RATE_JSON_PATH || undefined,
  // Which anchor/currency the configured rate is for. A static rate or an HTTP
  // feed pointed at the wrong corridor is a silent mispricing, so every source
  // refuses a mismatch rather than quoting it anyway.
  offrampRateCurrency: process.env.OFFRAMP_RATE_CURRENCY || undefined,
  offrampRateSourceAsset: process.env.OFFRAMP_RATE_SOURCE_ASSET || undefined,
  // How long an anchor-interactive job may sit at the upstream `incomplete`
  // status before pollCashOuts fails it as abandoned (issue 5.20). The seller
  // closed the anchor's window without finishing; without this the link would
  // stay `offramp_pending` indefinitely.
  offrampInteractiveTimeoutMs: num("OFFRAMP_INTERACTIVE_TIMEOUT_MS", 3_600_000),
  // How often the refund confirmation poller asks Horizon about submitted
  // refunds, in milliseconds (issue #538). The poller itself only starts when
  // `refundsEnabled` above is on. Default 15000.
  refundPollIntervalMs: num("REFUND_POLL_INTERVAL_MS", 15_000),
  // Testnet-only convenience secret for demo scripts (pnpm demo:seed / pnpm demo:reset).
  // Never set on public network.
  defaultSellerSecret: process.env.DEFAULT_SELLER_SECRET || undefined,
  // Bearer token required to read GET /metrics. Auto-generates an ephemeral one
  // (printed once at boot) if unset — the endpoint is always gated.
  metricsToken: process.env.METRICS_TOKEN || undefined,
  // Domain we identify as in SEP-10 challenges + stellar.toml. Should match where
  // this API is actually reachable in production.
  homeDomain: resolveHomeDomain(),
  webAuthDomain: process.env.WEB_AUTH_DOMAIN || resolveHomeDomain(),
  // Secret key for the identity that SIGNS SEP-10 challenges (our server, not any
  // seller). Auto-generates a throwaway testnet keypair if unset. Required on
  // public network — a login server's signing key must be stable across restarts.
  serverSigningSecret: process.env.SERVER_SIGNING_SECRET || undefined,
  // Ask the anchor for a SEP-10 `client_domain` challenge and co-sign it with
  // the server signing key, so anchors can attribute sellers to this deployment
  // (issue 3.12). Off by default; the anchor must support the parameter, and
  // HOME_DOMAIN must be publicly reachable so it can read Quay's stellar.toml.
  anchorClientDomain: (process.env.ANCHOR_CLIENT_DOMAIN ?? "false") === "true",
  // Symmetric secret for session JWTs minted after a SEP-10 login. Auto-generates
  // an ephemeral one on testnet if unset (sessions won't survive a restart);
  // required on public network.
  jwtSecret: process.env.JWT_SECRET || undefined,
  // Whether the session cookie gets the `Secure` attribute (only sent over
  // HTTPS). Defaults on; set COOKIE_SECURE=false for plain-http local dev,
  // where a Secure cookie would otherwise silently never be sent at all.
  cookieSecure: (process.env.COOKIE_SECURE ?? "true") !== "false",
  // Watcher concurrency and fairness settings
  watcherConcurrency: num("WATCHER_CONCURRENCY", 10),
  watcherMaxAccountsPerTick: num("WATCHER_MAX_ACCOUNTS_PER_TICK", 50),
  watcherCircuitBreakerThreshold: num("WATCHER_CIRCUIT_BREAKER_THRESHOLD", 5),
  watcherCircuitBreakerCooldownMs: num("WATCHER_CIRCUIT_BREAKER_COOLDOWN_MS", 60000),
  watcherIdleBackoffTicks: num("WATCHER_IDLE_BACKOFF_TICKS", 10),
  watcherAggressivePollTicks: num("WATCHER_AGGRESSIVE_POLL_TICKS", 5),
  shutdownTimeoutMs: num("SHUTDOWN_TIMEOUT_MS", 5000),
  // AES-256-GCM key (32 bytes, hex) for seller KYC field values at rest.
  // Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  // Required only when a real anchor is configured. "mock" never stores PII,
  // and "none" has no KYC lifecycle to store PII for.
  kycEncryptionKey:
    offramp === "testanchor" || offramp === "anchor" ? req("KYC_ENCRYPTION_KEY") : undefined,
  // TTL (ms) for caching SEP-12 KYC status lookups per seller before re-querying the anchor.
  kycStatusCacheMs: num("KYC_STATUS_CACHE_MS", 60000),
  // Retention window (days) for inactive seller KYC & identity data (NDPA compliance).
  // Purges seller KYC and payout fields after N days without activity. Default 730 (2 years).
  // Set to 0 to disable the retention purge.
  kycRetentionDays: num("KYC_RETENTION_DAYS", 730),
  // E2E harness mode (issue 5.7). "1" makes the API runnable with no network:
  // the ledger watcher never starts, the link-creation Horizon preflight is
  // skipped, and /__test__ routes are mounted that can mint a session and
  // inject a synthetic payment. Everything else — auth, the matcher, the
  // status machine, webhooks, the mock off-ramp — runs for real. See
  // routes/test-only.ts for exactly what the synthetic payment does and does
  // not verify.
  e2eTestMode: process.env.E2E_TEST_MODE === "1",
  // Seller-signed refunds (issue 8.29). Off unless explicitly switched on:
  // every refund is built and signed by the seller's own wallet, and a
  // half-built refund button on a live dashboard is a real-money risk. "1" or
  // "true" is on; anything else, including unset, is off. The gate to mount
  // with this value is refundsGate in middleware/refunds-gate.ts (the preflight
  // route in routes/links.ts still uses its own stand-in with the same rule).
  // render.mainnet.yaml keeps it off until issue 5.46 passes on testnet.
  refundsEnabled: process.env.REFUNDS_ENABLED === "1" || process.env.REFUNDS_ENABLED === "true",
  // Optional comma-separated list of previous 32-byte hex keys used for decrypting
  // older KYC records during key rotation.
  kycEncryptionKeyPrevious: process.env.KYC_ENCRYPTION_KEY_PREVIOUS || undefined,
  // Maximum allowed size (bytes) for multipart KYC file uploads (default 10 MiB).
  kycMaxUploadBytes: num("KYC_MAX_UPLOAD_BYTES", 10 * 1024 * 1024),
  // Paying a link in any asset through a strict-receive path payment (issue
  // 8.30). Only the exact string "true" turns it on; it is off on every
  // network until the live testnet test (issue 5.51) passes.
  pathPaymentsEnabled: process.env.PATH_PAYMENTS_ENABLED === "true",
  // Slippage allowed on a path payment's sendMax, in basis points (100 = 1%).
  pathPaymentsMaxSlippageBps: pathPaymentsMaxSlippageBps(),
  // Pay options whose full-amount price is more than this many basis points
  // worse than a 1% quote are hidden as too thin (issue #547). Default 300.
  pathPaymentsMaxPriceImpactBps: num("PATH_PAYMENTS_MAX_PRICE_IMPACT_BPS", 300),
  // Invoices capability flag (issue 8.31). Defaults to false on public, true
  // on testnet / local dev. Set explicitly via INVOICES_ENABLED="true"|"false".
  invoicesEnabled,
  // Which assets a buyer may pay a link with through a path payment (issue
  // 4.64): a comma-separated allowlist such as "native,EURC:GDHU...". Unset
  // means native (XLM) alone, so no asset is offered that nobody chose to
  // allow. A malformed entry stops the boot.
  pathPaymentsSourceAssets: parseSourceAssets(process.env.PATH_PAYMENTS_SOURCE_ASSETS),
  // How long a pay-options quote stands, in milliseconds (issue 4.64).
  // Default 30000; a whole number from 1000 to 300000.
  pathQuoteTtlMs: parseQuoteTtlMs(process.env.PATH_QUOTE_TTL_MS),
} as const;

// A production process with the e2e backdoors mounted would accept
// unauthenticated session minting and payments conjured from nothing. There
// is no configuration in which that is intended, so refuse to boot rather
// than trust deployment hygiene.
if (env.e2eTestMode && (process.env.NODE_ENV === "production" || network === "public")) {
  throw new Error(
    "E2E_TEST_MODE=1 with NODE_ENV=production or STELLAR_NETWORK=public: refusing to start. " +
      "The e2e test mode mounts routes that mint sessions and mark links paid " +
      "without authentication or a ledger; it exists for the local Playwright " +
      "suite only and must never reach a production deployment.",
  );
}

// Path payments on mainnet move real buyer funds through the SDEX; say so
// once at boot so the setting can never be on by accident (issue 8.30).
if (network === "public" && env.pathPaymentsEnabled) {
  console.warn(
    "[env] PATH_PAYMENTS_ENABLED=true on STELLAR_NETWORK=public: buyers can pay mainnet links in any asset through path payments.",
  );
}
