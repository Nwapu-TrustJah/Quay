# Runbook

Operational procedures for the Quay API (deploy target: Render, see
`render.yaml`; database: Turso/libSQL, external). Written for issue 8.6.

## Honest RPO/RTO

- **RPO (Recovery Point Objective): up to 24 hours.** Backups run on a
  nightly schedule (`.github/workflows/db-backup.yml`, 03:17 UTC). This is
  **not** continuous protection - a failure right before the next scheduled
  backup loses up to a full day of payment records, off-ramp job state, and
  encrypted KYC data. If that window is unacceptable for a given
  deployment, increase the backup frequency (the cron schedule and
  `pnpm db:backup` support running more often) rather than assume this
  document promises something it doesn't.
- **RTO (Recovery Time Objective): not independently measured against
  production data volumes.** The restore procedure below was exercised
  end-to-end against a scratch database with a handful of rows per table
  (see "Restore drill log") - the wall-clock time for that was well under a
  second, but that number does **not** extrapolate to a production-sized
  Turso database. Time the real restore path (`pnpm db:restore`) against a
  representative data volume before quoting an RTO to anyone relying on it.

## Required environment variables

`.env.example` documents every variable this service reads. This table is the
narrower question an operator actually asks at deploy time: **which ones will
break production if they are missing?** Everything not listed here has a safe
default.

| Variable | Required when | What breaks without it |
|---|---|---|
| `DATABASE_URL` · `DATABASE_AUTH_TOKEN` | always (prod) | No persistence; falls back to a local SQLite file inside the container, which is destroyed on every deploy |
| `KYC_ENCRYPTION_KEY` | `OFFRAMP=testanchor` or `OFFRAMP=anchor` | **Process will not boot.** `env.ts` resolves it with `req()` at module load and throws `Missing required env var: KYC_ENCRYPTION_KEY` |
| `ANCHOR_URL` · `ANCHOR_HOME_DOMAIN` | `OFFRAMP=anchor` | **Process will not boot.** `env.ts` resolves each with `req()` and throws `Missing required env var: ANCHOR_URL` (or `ANCHOR_HOME_DOMAIN`). There is deliberately no default. On the public network `ANCHOR_URL` must also be `https://` |
| `WEBHOOK_SECRET_ENCRYPTION_KEY` | `NODE_ENV=production` | Encrypts webhook signing secrets **and** seller anchor session tokens. **Process will not boot** (`createContainer()` calls `assertKeyConfigured()`). Before that check existed, it fell back to a hardcoded public dev key and 500'd on the first webhook registration |
| `JWT_SECRET` | `STELLAR_NETWORK=public`; strongly advised on testnet | **Process will not boot on public network** (`resolveJwtSecret()` in `apps/api/src/services/container.ts` throws). On testnet: auto-generated per boot, so every restart and deploy logs every seller out |
| `SERVER_SIGNING_SECRET` | `STELLAR_NETWORK=public`; strongly advised on testnet | **Process will not boot on public network** (`resolveServerSigningKeypair()` in `apps/api/src/services/container.ts` throws). On testnet: auto-generated per boot, so the `SIGNING_KEY` published in `stellar.toml` changes on every restart and any wallet that cached it breaks |
| `DEFAULT_SELLER_WALLET` | never — optional everywhere | Multi-tenant: sellers supply their own wallet at SEP-10 login and links pay that address. Set it only to give `/health` a wallet to report a USDC trustline for; unset, that field reads `not_configured`. On testnet, unset auto-generates a throwaway seller so `pnpm dev` needs no config |
| `HOME_DOMAIN` | any real deployment | Falls back to `localhost:8787`. SEP-10 challenges are issued for localhost and `stellar.toml` advertises `WEB_AUTH_ENDPOINT="https://localhost:8787/auth"` — **wallet login cannot work at all** |
| `CORS_ORIGINS` | always | The browser refuses the dashboard's cross-origin calls |
| `DEFAULT_SELLER_SECRET` | never on a server — only `pnpm demo:seed`/`demo:reset` read it | Nothing. Sellers sign the anchor's SEP-10 challenge and their withdrawals with their own wallets |
| `METRICS_TOKEN` | optional | Auto-generated per boot and printed once, so `/metrics` scraping breaks on each restart |
| `REDIS_URL` | more than one instance | See the scaling note below |
| `SINGLE_INSTANCE` | public network with no `REDIS_URL` | `true` asserts this deploy runs one instance. Boot fails without either. |

Generate each 32-byte hex key with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

`render.yaml` declares all of these; the `sync: false` entries must be filled in
from the Render dashboard on first deploy. Adding a new `req()` call to
`apps/api/src/env.ts` without adding the matching `render.yaml` entry is what
caused the 2026-07-31 outage — see `docs/FIXLOG.md` `BUG-4.11`. The same
mistake is possible in `apps/api/src/services/container.ts`, where
`resolveServerSigningKeypair()` (`SERVER_SIGNING_SECRET`) and
`resolveJwtSecret()` (`JWT_SECRET`) are also enforced at boot on public network.

### Scaling past one instance

Three structures are per-process unless `REDIS_URL` is set (two of them) or
at all (the third), and each silently loses its guarantee if a second instance
is started. The Render blueprint runs exactly one
instance, which is what makes the current setup correct — treat this as a hard
prerequisite, not a preference.

**This is now enforced at boot.** On the public network with no `REDIS_URL`,
`createContainer()` throws unless `SINGLE_INSTANCE=true` is set. Setting that
variable is a statement about your deployment, not a way to quiet a warning: if
you later scale the service up, set `REDIS_URL` in the same change. The two
failures it prevents — N× every rate limit, and one signed SEP-10 challenge
redeemable once per instance — are both invisible from outside the process,
which is why the guard is loud instead of a log line.

- **Rate limiting** — `MemoryStore` unless `REDIS_URL` is set. When Redis is
  configured but unreachable, throws, or exceeds `storeTimeoutMs` (default 500ms),
  the rate limiter degrades to an in-process `MemoryStore` so service is not
  disrupted, `/health` and `/ready` are completely exempt, degraded requests increment
  `rate_limit_store_errors_total{limiter}`, and warnings are throttled to 1/min.
  Already has a `RedisStore`; just configure it.
- **SEP-10 challenge nonces** — without `REDIS_URL`, `ChallengeService` holds
  used challenge hashes in an in-process `Map`, so a restart or a second
  instance makes an already-redeemed challenge redeemable again inside its
  15-minute window. With `REDIS_URL` set, the single-use claim moves to Redis
  (`RedisUsedChallengeStore`, an atomic `SET NX`) and is shared across
  instances.
- **Idempotency in-flight guard** — `idempotency()` tracks concurrent requests
  in a per-process `Map`. The persisted replay table still works; only the
  concurrent-duplicate guard is lost, and it guards a money endpoint.

## Promotion: dev to main

Two services, two branches, one direction of travel.

| | Branch | Service | Network | Database |
|---|---|---|---|---|
| **Staging** | `dev` | `quay-api` | testnet | the original Turso database |
| **Production** | `main` | `quay-api-mainnet` | public | a separate Turso database |

Both are declared in the blueprints (`branch:` on each service), so this is not
a convention someone has to remember — it is what Render reads.

**The flow.** Work lands on `dev`, which auto-deploys to the testnet service.
Exercise it there against play money. When it holds up, open a PR from `dev` to
`main`; CI runs, and the merge deploys to mainnet.

**Why this direction and not the reverse.** `main` is branch-protected (PR
required, linear history), so it can only ever contain code that passed CI and
a review gate. Pointing mainnet at `main` therefore means the public network
runs nothing that has not already been merged deliberately — and, because `dev`
deploys first, nothing that has not already run somewhere real.

**What this costs.** A mainnet fix is never a one-line push. It is a commit on
`dev`, a deploy, a check, a PR, a merge. That is the intended friction: the
alternative is a service that moves real money accepting changes nobody looked
at twice. For a genuine emergency, `main` still allows an admin bypass — use it
knowing you have skipped the testnet run, and open the `dev` PR afterwards so
the branches do not diverge.

**Keeping them in step.** After a hotfix or an out-of-band merge to `main`,
merge `main` back into `dev` before doing anything else. Divergence between the
two is how a change that was tested on testnet gets deployed to mainnet without
the fix that was applied directly to production.

## Mainnet: a second, separate service

Everything below this point was originally written against the single testnet
Render service (`quay-api`). After the mainnet cutover (`docs/MAINNET.md`)
there are **two independent services with two independent sets of secrets**:

| | Testnet (retired 2026-11-23) | Mainnet |
|---|---|---|
| Render service name | `quay-api` (retired) | `quay-api-mainnet` |
| Blueprint | `render.yaml` (blueprint preserved) | `render.mainnet.yaml` |
| `STELLAR_NETWORK` | `testnet` | `public` |
| API URL | `https://quay-api.onrender.com` (retired; service suspended) | the host Render assigns `quay-api-mainnet`, or your custom domain if `HOME_DOMAIN` is set — check the Render dashboard, do not assume it |
| Database | testnet Turso DB | a **separate** Turso DB — never point both services at the same one |
| Off-ramp | `testanchor` (SDF sandbox) | `anchor` (a real production anchor) or `none` |

Rotating, redeploying, or restoring one has **no effect** on the other. A
`DATABASE_URL` accidentally pointed at the wrong service's database is not a
typo that fails loudly — it is real payment data landing in (or being
overwritten by) the wrong environment.

### What's shared vs. what's per-environment

- **Shared** (same code path, same repo, just pointed at a different target):
  the push-to-`main` deploy trigger, the `/ready`-gates-traffic contract, the
  `pnpm db:restore` / `pnpm db:backup` scripts and backup file format, and the
  incident template at the bottom of this document.
- **Per-environment** (must be done once for *each* service, independently):
  which secrets are set (`render.mainnet.yaml`'s own header comment lists
  mainnet's full secret set — it includes `ANCHOR_URL` / `ANCHOR_HOME_DOMAIN` /
  `METRICS_TOKEN`, which testnet's `render.yaml` does not declare), which
  Render service's logs/deploys you are watching, and which backup file you
  restore from (see Restore below — testnet and mainnet backups are not
  interchangeable).

### Deploy — mainnet

Same push-to-`main` mechanism as the Deploy section below; Render rebuilds
both services from the same commit. What differs:

- Watch **`quay-api-mainnet`**'s own deploy logs for `/ready` — it is a
  separate Render service from `quay-api` with a separate log stream.
- The public-network guardrails in `apps/api/src/env.ts` throw at boot on a
  bad mainnet config (wrong off-ramp mode, a missing secret, a plain-HTTP
  anchor URL, and more — the full table is in `docs/MAINNET.md`). A mainnet
  deploy that fails to go `/ready` is very often a guardrail doing exactly its
  job, not a code regression — read the boot error before assuming otherwise.
- Run `docs/MAINNET.md` Phase 4's verification checklist after **every**
  mainnet deploy, not just the first — it is cheap, and it catches a wrong
  `SIGNING_KEY` or a rejected wallet signature before a real customer does.

### Rollback — mainnet

The Rollback section below (redeploy the previous successful build) applies
identically — just pick `quay-api-mainnet` in the Render dashboard instead of
`quay-api`.

To abandon a mainnet cutover entirely rather than roll back one bad deploy
(e.g. cutover happened before the service was actually ready for traffic),
follow `docs/MAINNET.md`'s own Rollback section instead: stop routing traffic
to `quay-api-mainnet` and point the web app's `NEXT_PUBLIC_API_URL` (and
`NEXT_PUBLIC_STELLAR_NETWORK`) back at testnet. Either way, payments already
settled on the public ledger cannot be rolled back — only the service in front
of them can be.

### Restore — mainnet

Same `pnpm db:restore` script and procedure as the Restore section below, with
two things that must never be crossed:

- **Restore only from a backup taken of `quay-api-mainnet`'s own database.**
  Restoring a testnet backup into the mainnet database replaces real
  payment/off-ramp/KYC rows with fake ones; restoring a mainnet backup into
  testnet leaks real seller PII into a lower-trust environment.
- Confirm whatever nightly backup job you set up for mainnet
  (`docs/MAINNET.md`'s Database note) is actually pointed at the mainnet
  `DATABASE_URL` *before* an incident, not while triaging one.

The quarterly scratch-drill procedure and the restore-drill log below are
shared — a drill exercises the backup/restore code path itself, which is
identical for both environments.

### Key rotation — mainnet

Same procedures as the Key rotation section below, run against
`quay-api-mainnet`'s own secret values — rotating a key on `quay-api`
(testnet) never touches mainnet's copy of that key, and vice versa. Two
mainnet-only notes:

- **`ANCHOR_URL` / `ANCHOR_HOME_DOMAIN`** only exist on mainnet
  (`OFFRAMP=anchor`). Changing anchors is not a rotation — treat it as picking
  a new anchor (`docs/MAINNET.md` Phase 1) and re-verify its SEP-10/SEP-38/
  SEP-6 support before pointing production traffic at it. They only **seed**
  the `anchors` table on the first boot; after that editing them changes
  nothing (the API logs `anchors.env_ignored`). See "Switching anchors" below.
- **`METRICS_TOKEN`** is `sync: false` on mainnet the same as testnet — rotate
  it the same way, but remember any external scraper reading the mainnet
  `/metrics` endpoint needs the new token too.

## Switching anchors

Anchors live in the `anchors` table, not in the environment. The first boot
after upgrading inserts one row from `ANCHOR_URL` / `ANCHOR_HOME_DOMAIN` /
`OFFRAMP_PROTOCOL` / `OFFRAMP_TYPE` / `OFFRAMP_RATE_SOURCE`, so an existing
deployment carries on unchanged. Change it with the CLI, which uses the same
`DATABASE_URL` / `DATABASE_AUTH_TOKEN` as the API (no redeploy; the running API
re-reads the table every few seconds):

```bash
node scripts/anchors.mjs list
node scripts/anchors.mjs add anchor2.example --url https://anchor2.example --corridors KES --protocol auto
node scripts/anchors.mjs disable anchor1.example     # and `enable` to undo
```

- **Moving to a new anchor with no downtime:** `add` the new one, check it with
  `pnpm preflight:mainnet`, then `disable` the old one. A disabled anchor takes
  no new cash-outs but its withdrawals in flight keep polling on it, so nothing
  is stranded; sellers sign in to the new anchor with their own wallet (it is a
  new SEP-10 session per anchor).
- **Corridors:** `--corridors NGN,KES` limits an anchor to those payout
  currencies; none listed means any. A cash-out in a currency no enabled anchor
  serves is `422 corridor_unavailable`.
- **A bad row** (for example a rate source that cannot be configured) is logged
  as `anchor.build_failed` and that anchor is skipped; at boot it stops the
  process, as before.
- **Not yet per anchor:** the dashboard's identity panel and `/seller/kyc` act on
  the default anchor only. The cash-out KYC gate does use the anchor that serves
  the currency.

## Uptime monitoring

`scripts/uptime-check.mjs` (`.github/workflows/uptime.yml`) checks every
configured environment on one schedule, each with its own history series and
its own section in `docs/STATUS.md` — a healthy testnet can never stand in
for an unmonitored mainnet (issue 8.8).

**Testnet is opt-in** with no hardcoded fallback URLs (issue 8.26). It is checked
only when configured via `UPTIME_TESTNET_API_URL` (or the legacy `UPTIME_API_URL`)
and `UPTIME_TESTNET_WEB_URL` (or legacy `UPTIME_WEB_URL`). When unset, the testnet
environment is skipped rather than checked against retired endpoints. Set them
as repository **Variables**, like the mainnet ones below. The old unprefixed
`api` / `web` / `synthetic` history rows leave `docs/STATUS.md` as soon as
testnet is unconfigured, and are dropped from `docs/uptime-state.json` 90 days
after their last check.

**README status badges track mainnet production** (`uptime-badge-mainnet-api.json`,
`uptime-badge-mainnet-web.json`, `uptime-badge-mainnet-synthetic.json`).

**History persistence**: `.github/workflows/uptime.yml` restores `docs/uptime-state.json`
from `origin/status` before running checks, ensuring historical data accumulates across
consecutive workflow runs.

**Cold start tolerance**: To prevent false alerts when free hosting instances (such as Render)
spin up from idle (~30-40s), the API check allows a 15s initial timeout, followed by a
single retry with a 60s timeout before declaring an outage. The check is only recorded as
up if the retry returns HTTP 200.

**Mainnet is checked only once you configure it — there is no default of any
kind.** Set these as repository **Variables** (Settings → Secrets and
variables → Actions → Variables — they're plain hostnames, not secrets):

| Variable | Required | What it does |
|---|---|---|
| `UPTIME_MAINNET_API_URL` | **set this once `quay-api-mainnet` exists** | e.g. `https://quay-api-mainnet.onrender.com` (`render.mainnet.yaml`'s `quay-api-mainnet`). Unset means mainnet is skipped entirely, not silently checked against the testnet URL. |
| `UPTIME_MAINNET_WEB_URL` | **set this: the README web badge reads it** | `https://quay-web.vercel.app`, which serves the mainnet app. Unset means no mainnet web check, and the README's web badge has no data. |
| `UPTIME_MAINNET_SYNTHETIC_CHECK` | optional, default off | Set to `1` to also POST a throwaway `/links` synthetic **write** check against mainnet, same as testnet already does. Left off by default: it would write a real row into the production database on every successful run. When on, it reports under `mainnet-synthetic-write` so its history never mixes with the read probe's. It reuses `UPTIME_MAINNET_API_KEY`, which then needs `links:read` **and** `links:write` (plus the ability to cancel) — see the key procedure below. |

`UPTIME_MAINNET_API_KEY` is a repository **secret**, not a variable. Create it
as follows (issue 8.27 / #526 — the contributor who wrote the probe cannot do
this, only the repo owner can):

1. Sign in to the mainnet dashboard and open **API keys → Create**.
2. Name it `uptime-read` and grant exactly the `links:read` scope. Nothing
   else: this key is only ever used for `GET /links?limit=1`.
3. Copy the key — it is shown once — and add it under **Settings → Secrets and
   variables → Actions → Secrets** as `UPTIME_MAINNET_API_KEY`.

**The read-only probe (`mainnet-synthetic`) is on by default** once
`UPTIME_MAINNET_API_URL` is set, and it is the one check that proves the
production authenticated path without touching data: it sends
`GET /links?limit=1` with the key above and expects `200`. `GET /links` accepts
any authenticated seller, so `links:read` alone is enough. Nothing is created,
cancelled or written.

**A missing or rejected key.** If `UPTIME_MAINNET_API_KEY` is unset, the probe
reports **`NOT CONFIGURED`** in the workflow log and records nothing — no failure,
no dropped uptime percentage, no incident issue. That is deliberate: a missing
secret is a configuration gap, not an outage, and reporting it as downtime
(the old behaviour, when the check merely 401'd) produced a permanently red
badge for a credential nobody had created. A key that *is* configured but
rejected with `401` is a real failure: the key was revoked, lost its
`links:read` scope, or belongs to another environment.

When both environments are configured they are watched at once, on the same
schedule, with separate history series — a green testnet can never stand in for an unmonitored mainnet.
Testnet keeps the unprefixed target ids (`api` / `web` / `synthetic`); mainnet's
are prefixed (`mainnet-api` / `mainnet-web` / `mainnet-synthetic` /
`mainnet-synthetic-write`).

Once `UPTIME_MAINNET_API_URL` is set, the next run adds a `## Mainnet`
section to `docs/STATUS.md` and starts filing incidents titled
`🔴 Uptime: Mainnet — API is down` (the environment name is always in the
title and body — see `renderStatusMd`/`buildTargets` in the script) instead of
the ambiguous `🔴 Uptime: API is down` a pre-8.8 reader might mistake for
testnet.

**Cadence, honestly.** The cron asks for `*/5`. GitHub does not deliver that:
scheduled workflows on a free public repo are best-effort and coalesced under
load, and the measured gaps were ~30-42 minutes at best (2026-08-18) and ~3
hours (2026-09-06). Treat this as "checked periodically", not "checked every 5
minutes" — and specifically do NOT rely on it to keep a free Render instance
awake, because every observed gap exceeds the 15-minute idle timeout.

**Where the output lives.** The scheduled run is on, but it does not commit to
`main`. It writes `docs/uptime-state.json`, `docs/STATUS.md` and the
badge JSON to a dedicated **`status` branch**, and the README badges read from
there. The pinger was originally disabled in `a0f06d1` because a commit every
five minutes buried the repo's real history — 470 commits are that bot — and a
bot push cannot satisfy main's branch protection anyway. The copy of
`docs/STATUS.md` on `main` is a snapshot and will lag; the live one is on
`status`.

A spun-down Render instance is not running the settlement watcher, and this
workflow does not prevent that — see the cadence note above. What limits the
damage is that the watcher resumes from its persisted cursor: a payment is
marked paid late, not lost. Buying `starter` is what actually removes the
problem.

### Nightly anchor probe

The probe has two steps. The first runs the protocol endpoints (SEP-1, SEP-10,
SEP-38, SEP-6 and SEP-24) and needs no setup. The second, **"Full seller-signed
cash-out"** (`packages/offramp/test/testanchor-full-cashout.test.ts`), does what a
real seller does against testanchor: sign in with a wallet-signed SEP-10 challenge,
pass SEP-12 KYC, quote, start the SEP-6 withdrawal, **send the USDC to the anchor on
Horizon testnet with the anchor's exact memo and memo type**, then poll until the
anchor moves past `pending_user_transfer_start`. The test process signs that payment
with the probe key, standing in for the seller's wallet; no server code holds a key.

**Secret to configure.** Add the repository Actions secret
`TEST_ANCHOR_SELLER_SECRET`: the secret seed of a **dedicated, testnet-only** key,
used for nothing else. Without it the full cash-out step is skipped (the job
summary says so) and the first step still runs, with a random throwaway key.

**What the probe sets up itself.** On each run it creates the account through
Friendbot if it does not exist and adds the testnet USDC trustline
(`GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`). It cannot mint USDC.

**Topping up USDC.** Each run sends `PROBE_CASHOUT_AMOUNT` (default `1`) testnet USDC
to the anchor, so the balance falls by about that much per night. When it runs low
the **prepare** stage fails with "holds N testnet USDC but needs 1". Refill the key's
account with testnet USDC from Circle's testnet faucet (<https://faucet.circle.com>,
Stellar testnet) or through testanchor's deposit flow using the SDF demo wallet
(<https://demo-wallet.stellar.org>), importing the probe key. Both need a browser
and cannot be automated by the nightly job; keep 30 or more USDC on the account.
If testanchor's minimum withdrawal exceeds 1 USDC, add `PROBE_CASHOUT_AMOUNT` (for
example `"10"`) to that workflow step's `env`.

**Reading a failure.** Tests are named `stage N/7 <stage>` and later stages are
skipped once one fails, so the first red test is where the flow broke: `prepare`
(account or balance), `auth` (SEP-10), `kyc` (SEP-12), `quote` (SEP-38), `withdraw`
(SEP-6 `/withdraw`, or no transfer instructions), `transfer` (Horizon payment),
`settlement` (the anchor never saw the payment). The job summary also lists the last
stage completed and per-stage timings, and the auto-filed issue names the failing
flow and stage.

**Run it locally** with a funded probe key:
`RUN_LIVE_ANCHOR_TESTS=1 SELLER_SECRET_KEY=S... OFFRAMP_TYPE=bank_account pnpm --filter @checkout/offramp exec vitest run test/testanchor-full-cashout.test.ts`.
It is skipped, never failed, when `SELLER_SECRET_KEY` is missing. The SEP-12 test
values the probe submits (`PROBE_KYC_VALUES` in `test/live-probe.ts`) are best
guesses at what testanchor accepts; if the **kyc** stage fails with "no test value
for", add that field there.

**Turning the anchor probe off.** `.github/workflows/anchor-probe.yml` runs a
nightly SEP-1 → SEP-10 → SEP-38 → SEP-6 flow, plus the SEP-24 interactive path
(`/sep24/info`, then `initiate()` returning an https interactive URL on the anchor), against `testanchor.stellar.org`.
When it fails it files (or comments on) an issue **and** fails the run, so the
Actions list and the README badge go red. It covers the testnet cash-out path,
which exists whatever mainnet does, and it is the only live check of that path:
the regular CI run skips the live suite (`RUN_LIVE_ANCHOR_TESTS` is unset).
Leave it on for as long as the testnet deploy runs `OFFRAMP=testanchor`. Setting
the repository variable `ANCHOR_PROBE_DISABLED=1` skips it, and is only right
when no deployment you operate cashes out through an anchor at all. A
payments-only mainnet (`OFFRAMP=none`) does not need the probe, but it is not a
reason to disable it while testnet still does.

### Nightly path payment probe

`.github/workflows/path-payment-probe.yml` runs `apps/api/test/live/path-payment.live.test.ts`
nightly at 05:00 UTC with `RUN_LIVE_PATH_TESTS=1`, in its own workflow: it used to
be a step inside `anchor-probe.yml`, where `ANCHOR_PROBE_DISABLED=1` — documented
for operators who cash out through no anchor — quietly turned off the gate too.
The probe does not depend on an anchor.

It verifies the end-to-end "pay with any asset" loop on live Stellar testnet, and
every stage asserts the **API's** answer. Nothing falls back to Horizon, so a
broken flow fails the job instead of being re-checked behind the API's back:
1. **Self-seeded SDEX liquidity:** It creates a throwaway issuer, mints USDC,
   funds a market maker via Friendbot, and places a `manageSellOffer` selling USDC
   for XLM at a fixed price. The test never depends on public testnet liquidity,
   and testnet resets do not break it.
2. **Participant setup:** Funds a seller with a USDC trustline and a buyer holding
   XLM only (no USDC trustline).
3. **API boot:** Boots the real container in-process against a throwaway SQLite
   database with `PATH_PAYMENTS_ENABLED=1`, mounts the real `/links` and `/r`
   routes, and creates a 10 USDC link.
4. **Pay options:** `GET /links/:id/pay-options` must offer XLM for the 10 USDC at
   the seeded price; any failure other than the route not existing fails the job.
5. **Price moved:** `POST /links/:id/submit` must refuse a `sendMax` far above the
   API's own quote with `409 payment_rejected`, `reason: price_moved`.
6. **Settlement:** `POST /links/:id/submit` relays the quoted
   `path_payment_strict_receive`, the watcher matches it, and the link is `paid`
   with exactly 10 USDC delivered.
7. **What the buyer paid with:** `GET /r/:reference` must report `paidWith` XLM.

**Dependencies.** Stages 4 and 7 need #548 (`GET /links/:id/pay-options`), stages
5 and 6 need #549 (relaying a validated path payment), and stage 7 needs #550
(record what the buyer paid with). Until those are on `dev`, the stage is skipped
with the issue named in the skip message — it never re-checks Horizon. A probe run
whose stages all skipped proves nothing, so read the summary before trusting a
green job.

**Production go-live requirement:** Turning `PATH_PAYMENTS_ENABLED=true` on in
production (issue 8.30) strictly requires this nightly job to be green. Path
payments stay disabled on mainnet until this live testnet suite has passed.
See [Paying in any asset](PAY-WITH-ANY-ASSET.md) for configuration and operator details.

**Run it locally:**
`RUN_LIVE_PATH_TESTS=1 pnpm --filter @checkout/api exec vitest run test/live/path-payment.live.test.ts`
(the file sets `PATH_PAYMENTS_ENABLED=1` for its own in-process container; the
workflow sets it too, as the switch the probe gates).
Without `RUN_LIVE_PATH_TESTS=1`, the test is skipped cleanly and normal test suites
stay offline with zero network calls.

### Nightly refund probe

`.github/workflows/refund-probe.yml` runs `apps/api/test/live/refund.live.test.ts`
nightly at 04:30 UTC: it pays a 2 USDC link on testnet, asks the API for a
0.5 USDC refund, signs the returned XDR with the seller's key, submits it
through the API, and checks the refund lands on the ledger with memo
`refund <reference>` — then checks a second refund of 1.6 USDC is refused
with `409 refund_exceeds_refundable`. This test is the gate for enabling
`REFUNDS_ENABLED` on mainnet (issue 8.29): refunds stay off until it passes.
When it fails it files (or comments on) an issue with the `refund-probe` label
**and** fails the run.

**Secret to configure.** Add the repository Actions secret
`TEST_REFUND_FUNDER_SECRET`: the secret seed of a **dedicated, testnet-only**
key, used for nothing else, holding testnet USDC. Each run transfers 2.5 USDC
from it to the buyer's probe account, so the balance falls by about that much
per night; keep 30 or more USDC on the account and refill it from Circle's
testnet faucet (<https://faucet.circle.com>, Stellar testnet) when it runs low.
Without the secret the prepare stage is skipped, not failed, and the run
passes vacuously — the job summary says so.

**Reading a failure.** Tests are named `stage N/6 <stage>` and later stages are
skipped once one fails, so the first red test is where the flow broke:
`prepare` (account or balance), `boot` (API boot, webhook or link creation),
`pay` (the buyer payment or the watcher marking the link paid),
`prepare-refund` (the unsigned refund XDR), `submit-refund` (signing,
submission or ledger confirmation), `over-refund` (the 1.6 USDC refusal). The
job summary also lists the last stage completed and both transaction hashes.

**Run it locally** with a funded key:
`RUN_LIVE_REFUND_TESTS=1 REFUND_PROBE_FUNDER_SECRET=S... pnpm --filter @checkout/api exec vitest run test/live/refund.live.test.ts`.
It is skipped, never failed, without `RUN_LIVE_REFUND_TESTS`. Until the refund
endpoints land (issues #535, #537), the refund stages skip on the missing
route — the pay half still runs live. For a manual run with accounts you
already funded, pass `REFUND_PROBE_BUYER_SECRET` and
`REFUND_PROBE_SELLER_SECRET` instead of the funder secret.

## Deploy

Render deploys `apps/api` as a single Docker web service. The starter plan is
what keeps it always on; the free tier spins down after 15 min idle, which
stops the watcher loop and cash-out poller until the next request. Both
blueprints (`render.yaml`, `render.mainnet.yaml`) currently declare
`plan: free`, so check the plan in the Render dashboard rather than assuming it.
Pushing to a service's branch (`dev` for `quay-api`, `main` for `quay-api-mainnet`)
triggers Render's auto-deploy. The web
app deploys separately to Vercel.

1. Confirm `pnpm typecheck && pnpm test && pnpm build` is green on `main`
   (CI - `.github/workflows/ci.yml` - already gates this on every push/PR).
2. Render picks up the new commit and rebuilds `apps/api/Dockerfile`.
3. Watch the Render deploy logs for the health check (`/ready`) to go green —
   **not** `/health`. `render.yaml`/`render.mainnet.yaml`'s `healthCheckPath`
   and the Dockerfile's own `HEALTHCHECK` both gate traffic on `/ready`, which
   checks the database is actually reachable; `/health` is liveness-only and
   returns `ok: true` unconditionally, so watching it go green tells you the
   process started, not that it can serve a request.
4. Confirm the watcher loop resumed: check for `payment ... ->` log lines, or
   query `watcher_cursors` for a recent `updated_at` on a watched account.

## Rollback

1. In the Render dashboard, redeploy the previous successful deploy (Render
   keeps prior build artifacts - this is faster and safer than reverting the
   commit and waiting for a fresh build).
2. If the bad deploy included a schema change, assess whether the previous
   code version is compatible with the *new* schema before rolling back the
   code alone. Schema changes ship as Drizzle migration files in
   `apps/api/drizzle/` and are applied automatically at API boot
   (`bootstrap()` → `runMigrations()` in `apps/api/src/db/`, serialised by a
   `_migration_lock` row); nothing is rolled back for you. An old binary
   talking to a newer schema is the common case and usually safe when the
   migration only added tables or columns, but a column removal or rename
   would not be.
3. If rollback doesn't resolve the incident, fall back to the restore
   procedure below against the most recent backup.

## Restore

`pnpm db:restore <backup-file> <target-database-url> [target-auth-token]`

- `target-database-url` is a **required, explicit argument** - this command
  never reads `DATABASE_URL` from the environment, specifically so a stray
  invocation can't silently overwrite whatever database the current shell
  happens to be pointed at.
- The backup file must be decryptable with the `BACKUP_ENCRYPTION_KEY`
  currently in the environment (same key used to create it).
- The script recreates the schema in the target (via `bootstrap()`) before
  inserting rows, then verifies every table's restored row count against the
  backup's own manifest and exits non-zero on any mismatch.

**Restoring into production** (real incident, not a drill):

1. Get the intended target's connection details (a *new* Turso database, not
   the broken one in place - restoring over a live, possibly-still-being-
   written-to database compounds the problem).
2. Run `pnpm db:restore <backup-file> <new-turso-url> <new-turso-token>`.
3. Confirm the printed row counts look right for the backup's age (compare
   against the last known-good row counts in monitoring/logs, if available).
4. Point `DATABASE_URL`/`DATABASE_AUTH_TOKEN` (Render env vars) at the new
   database and redeploy.
5. Update this runbook's restore-drill log below with the real incident
   details - a real restore is itself a rehearsal for the next one.

**Quarterly scratch-database drill** (per issue 8.6's own requirement - this
is a rehearsal, done against a throwaway database, not production):

1. Take (or reuse the most recent nightly) backup.
2. `pnpm db:restore <backup-file> file:./scratch-drill.db` (a local scratch
   file is sufficient - the goal is exercising the procedure, not testing
   against Turso specifically).
3. Spot-check a handful of restored rows against what you expect.
4. Delete the scratch file. Record the drill below.

### Restore drill log

| Date | Performed by | Result | Notes |
|---|---|---|---|
| 2026-07-28 | automated (this change) | **Passed** - see transcript below | Performed via a Python mirror of the backup/restore procedure, not the actual `scripts/db-backup.ts`/`scripts/db-restore.ts` - **no Node.js runtime was available in the environment this change was authored in**, so the real TypeScript scripts could not be executed directly. The mirror used the exact same bootstrap DDL (copied from `apps/api/src/db/client.ts`), the same JSON dump shape (`dumpDatabase`'s table-name → row-object-array structure), and the same AES-256-GCM wire format (`[iv(12)][authTag(16)][ciphertext]`, matching `scripts/lib/backupCrypto.ts`) that the real scripts implement - so the *procedure* (schema recreation, encrypt, decrypt, row-for-row restore, count + content verification, and tamper-detection via the GCM auth tag) was genuinely exercised end to end, even though the real `.ts` files themselves weren't run. **A maintainer with a working Node install should run the actual `pnpm db:backup` / `pnpm db:restore` once to confirm parity with this drill before relying on it.** |

```
[backup]  wrote backup.db.json.enc (1043 bytes, encrypted)
[backup]  row counts: {'sellers': 1, 'links': 1, 'webhooks': 0, 'webhook_deliveries': 1, 'watcher_cursors': 1, 'processed_tx': 1}
[restore] manifest row counts:  {'sellers': 1, 'links': 1, 'webhooks': 0, 'webhook_deliveries': 1, 'watcher_cursors': 1, 'processed_tx': 1}
[restore] restored row counts:  {'sellers': 1, 'links': 1, 'webhooks': 0, 'webhook_deliveries': 1, 'watcher_cursors': 1, 'processed_tx': 1}
[restore] verified: True
[restore] spot-check links row: ('ref-001', '25.00', 'paid')
[restore] DRILL PASSED
```

A separate check confirmed the encryption is genuinely tamper-evident, not
just obfuscation: flipping a single bit in an encrypted blob's ciphertext
causes decryption to raise `InvalidTag` rather than silently returning
corrupted data.

## Key rotation

- **`KYC_ENCRYPTION_KEY`**: encrypts seller SEP-12 KYC field values at rest using AES-256-GCM.
  Blob format is `v1:<keyId>:<base64(iv||authTag||ciphertext)>`, where `keyId` is the first 8 hex characters of the key's SHA-256 digest.
  Zero-downtime rotation procedure:
  1. Generate a new key: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
  2. Update environment variables in your deployment dashboard:
     - `KYC_ENCRYPTION_KEY`: `<new_key>` (primary for all new writes)
     - `KYC_ENCRYPTION_KEY_PREVIOUS`: `<old_key>` (or comma-separated list of previous keys for decrypting older records)
  3. Redeploy the API. The service will immediately encrypt all new submissions under the new key while continuing to read older records seamlessly.
  4. Run dry-run scan to verify: `pnpm kyc:rotate-key --dry-run`
  5. Run the background re-encryption: `pnpm kyc:rotate-key`
  6. Verify the Prometheus metric `kyc_non_primary_key_rows` drops to `0`
     (it counts `seller_kyc` rows only and is read at API boot, so restart or
     redeploy to refresh it).
  7. Caveat: `pnpm kyc:rotate-key` re-encrypts `seller_kyc` only. The same key
     also protects `seller_profile.value_encrypted` and
     `sellers.payout_fields_encrypted`, which are re-encrypted under the new
     key only when a seller next writes them. Keep
     `KYC_ENCRYPTION_KEY_PREVIOUS` in place until those rows have been
     rewritten, then remove it; removing it earlier makes the remaining rows
     unreadable.
- **`BACKUP_ENCRYPTION_KEY`**: generate a new key, but **keep the old key
  available** (e.g. as `BACKUP_ENCRYPTION_KEY_PREVIOUS` in your secret store)
  until every backup encrypted under it has passed its retention window -
  old backups are not re-encrypted in place. Set the new key as
  `BACKUP_ENCRYPTION_KEY` going forward; new backups use it immediately.
  Restoring an old backup requires temporarily using the key it was actually
  encrypted with.
- **`DATABASE_AUTH_TOKEN` (Turso)**: create a new token
  (`turso db tokens create <db>` or the Turso dashboard), update the Render
  env var, redeploy, then revoke the old token once the new deploy is
  confirmed healthy.
- **`DEFAULT_SELLER_SECRET`**: not a server secret any more. The API never
  signs with it; each seller signs their own anchor login and withdrawals. If
  a deployment still has it set, unset it. Only the local demo scripts use it.
- **`WEBHOOK_SECRET_ENCRYPTION_KEY`**: encrypts webhook signing secrets
  (`webhooks.secret_encrypted`) and every seller's anchor bearer token
  (`anchor_sessions.token_encrypted`). It has no previous-key slot, so
  replacing it makes both unreadable (AES-GCM authentication fails). There is
  no re-encryption tool. After redeploying with the new key:
  - **Anchor sessions** are dropped and re-created. The first read of an
    unreadable session deletes the row and logs `anchor_session.undecryptable`
    (no token material); the caller then raises `anchor_auth_required` and the
    seller signs in to the anchor again. A seller who changes wallet also has
    to sign in again: a session is only honoured for the account it was issued
    to.
  - **Webhook secrets** must be re-issued. Deliveries to a webhook whose secret
    cannot be decrypted are dead-lettered. Each seller rotates the secret with
    `POST /webhooks/:id/rotate-secret`. That route never decrypts the old
    value, so it works, and the unreadable old value is not used to sign during
    the overlap window. The new secret is shown once.
- **`KYC_ENCRYPTION_KEY`**: see the zero-downtime procedure above. Dropping the
  old key before `pnpm kyc:rotate-key` has finished makes the stored identity
  unreadable and sellers must resubmit it.
- **`DEFAULT_SELLER_SECRET`** (see above) and **`SERVER_SIGNING_SECRET`**,
  **`JWT_SECRET`**, **`METRICS_TOKEN`**, **`TELEMETRY_TOKEN`** and
  **`REDIS_URL`**: rotate by changing the value and redeploying. The full
  inventory, with what breaks and what survives for each, is in
  [SECURITY.md](../SECURITY.md#secret-inventory-and-rotation).

## Anchor outage

`OFFRAMP=testanchor` drives real SEP-10/SEP-38/SEP-6 calls against an
external anchor. When the anchor is down or erroring:

- `triggerCashOut` (`apps/api/src/services/link-service.ts`) wraps the
  quote/initiate calls. Thrown failures normally become HTTP 502; an open
  health breaker returns HTTP 503 `anchor_unavailable`. Hung upstream
  requests can still delay the response.
- `pollCashOuts` (used by `startCashOutPoller` in
  `apps/api/src/worker/watcher-loop.ts`) catches each per-job status error,
  logs `[offramp] poll failed for link <id>: <message>` (the raw message stays
  in a process-local `lastPollErrorByLinkId` map, never persisted or exposed),
  and stores a sanitized reason and message on the job
  (`offramp_jobs.last_poll_reason` / `last_poll_error` / `last_poll_error_at`),
  which `GET /links/:id/detail` returns as `offrampPoll`. Each failing link
  backs off independently from 2 seconds to a 60-second cap (the backoff is
  in-memory and resets on restart), so one sick anchor does not crash the loop
  or block healthy jobs. A successful poll clears the stored error and backoff.
- Links stuck in `offramp_pending` during an outage resume polling
  automatically after their per-link backoff expires and the anchor recovers
  - no manual intervention is needed unless the outage is prolonged (see
  "Stuck `offramp_pending` job" below for the manual path if you don't want
  to wait).
- Do not switch an environment to `OFFRAMP=mock` during a live-anchor
  incident. Production uses `OFFRAMP=anchor`; public-network guards reject
  `mock`, and changing adapters while jobs exist can make real jobs settle
  against the wrong state store. Keep the current adapter and let its
  per-link retries resume; escalate a prolonged outage instead of replacing
  the adapter.

For failures that affect one seller or begin after an anchor configuration
change, use the matching procedure under "Anchor incidents" below rather than
the whole-anchor outage procedure.

## Anchor incidents

Use these procedures when the anchor is reachable but rejects one seller,
refuses or fails a withdrawal, publishes a replacement SEP-1 key, or no
longer recognises a seller's wallet identity. Do not repair any of these by
editing seller or off-ramp state directly.

### KYC rejected

**Symptom:** `GET /seller/kyc` returns HTTP 200 with `status: "REJECTED"` and
the anchor's `message`. A cash-out attempt is refused with HTTP 403
`{"error":"kyc_required"}`. The route log contains
`cashout.request.error`; there is no KYC-specific log event and no
`cashout.error`, because the cash-out never reaches quote or initiate. The
status and message come from `getSep12Customer` in
`packages/offramp/src/sep12.ts`, are persisted by `TestAnchorKyc` in
`packages/offramp/src/kyc.ts`, and trigger `assertKycAccepted` in
`apps/api/src/services/link-service.ts`.

**What Quay does automatically:** Before each quote or cash-out, Quay
re-fetches SEP-12 state, saves the anchor's status and message, and refuses
anything other than `ACCEPTED`. A corrected submission through
`PUT /seller/kyc` is immediately re-synchronised with the anchor.

**What the operator does:** Relay the anchor's message exactly. Ask the seller
to correct the identity data and resubmit through `PUT /seller/kyc` as the
anchor directs. Confirm `GET /seller/kyc` returns `ACCEPTED` before the seller
retries the cash-out.

**What the operator must not do:** Never change `seller_kyc.status`,
`seller_kyc.customer_id`, or encrypted KYC fields by hand. Do not tell the
seller to falsify identity data or bypass the KYC gate.

**Who to contact:** The seller owns the submitted identity data; the
configured anchor's compliance or support team owns the rejection and the
required correction.

### Customer frozen or withdrawal refused

**Symptom:** The link becomes `offramp_failed`. If the seller has an active
webhook registration, their endpoint receives `offramp.failed` with the
anchor's `reason`; otherwise check the authenticated link detail. Logs contain
`anchor.sep6.status.ok` with `status` equal to `error`, `refunded`,
`expired`, `no_market`, `too_small`, or `too_large`, followed by
`link.transition` from `offramp_pending` to `offramp_failed`. `mapSep6Status` and `TestAnchorOffRamp.status` in
`packages/offramp/src/testanchor.ts` perform the mapping;
`pollCashOuts` in `apps/api/src/services/link-service.ts` persists the
transition and webhook.

**What Quay does automatically:** Quay records the raw anchor status in
`offramp_jobs.external_status`, stores the anchor message in
`offramp_jobs.last_error` (or a generated withdrawal-failed message), and
moves the link to `offramp_failed`. Quay never takes custody. If the cash-out
returned transfer instructions and the seller confirms submission, the asset
payment went directly from the seller's wallet to the anchor. Quay stores only the
hash the seller's browser reported after sending (`offramp_jobs.seller_tx_hash`,
via `POST /links/:id/cash-out/transfer-sent`), as an unverified claim, and it
neither refunds nor reverses the payment. Any refund is the anchor's process.

**What the operator does:**

1. Find the job and preserve the anchor's evidence:
   ```sql
   SELECT job_id, link_id, seller_id, account, external_status,
          last_error, seller_tx_hash, created_at, updated_at
   FROM offramp_jobs
   WHERE job_id = '<anchor job id>' OR link_id = '<link id>';
   ```
   If there is no job row, stop. Preserve `cashout.error` and
   `cashout.request.error`, determine whether quote/initiate was refused or
   job state was lost, and contact anchor support. Do not create a job row.
2. Read `seller_tx_hash` from the job row: it is the hash the seller's
   browser reported, a claim to verify, and the reconciliation report (below)
   checks it on Horizon. If it is empty, ask the seller for the Stellar
   transaction hash of their payment to the anchor. If they do not have it, search `offramp_jobs.account` on the
   configured `HORIZON_URL` or a block explorer around `created_at`, and
   verify the destination, asset, amount, memo, and successful status against
   the cash-out instructions or the anchor's transaction record. `links.tx_hash` is the buyer's
   payment, not the seller's transfer to the anchor. If no transfer instructions were returned or the
   seller cannot confirm submission, do not assume funds moved; reconcile the
   account and ask the anchor.
3. Give the seller, transaction hash, `job_id`, `external_status`,
   `last_error`, and timestamps to anchor support. Ask the anchor to confirm
   why the customer or withdrawal failed and whether it has refunded,
   reversed, or still holds the funds. Do not ask the seller to send the
   assets again until the anchor confirms that is safe.

**What the operator must not do:** Do not edit `offramp_jobs`, `links`, or
`seller_kyc` to retry or force settlement, and do not send a refund from a
Quay-operated account. Do not treat a null `last_error` as proof that no
failure occurred; preserve the raw `external_status` and ask the anchor.

**Who to contact:** The seller for the transfer hash and payment history;
the configured anchor's support or operations team for the customer hold,
transaction disposition, and any refund.

### SEP-1 `SIGNING_KEY` rotated

**Symptom:** A seller requesting a new anchor session receives HTTP 502
`{"error":"challenge_rejected","message":"Anchor SEP-10 challenge rejected:
..."}` from `POST /seller/anchor-auth/challenge`, or HTTP 400
`challenge_rejected` from `POST /seller/anchor-auth`. A successful new login
would log `anchor.sep10.seller_auth.ok`; a rejected challenge does not emit
that event or a separate rejection log. `SellerAnchorAuth.verify` in
`packages/offramp/src/anchor-session.ts` rejects a challenge signed by any key
other than the cached SEP-1 `SIGNING_KEY`, and the routes map that rejection
in `apps/api/src/routes/anchor-auth.ts`.

**What Quay does automatically:** Quay refuses to show or relay an
unverified challenge, so the seller is never asked to sign a transaction that
does not match the published key. Existing anchor sessions remain usable
until their JWTs expire. `AnchorDiscovery` re-reads the SEP-1 file at most every
5 minutes and drops its cache when the health probe sees a different
`SIGNING_KEY` (issue 3.23), so a genuine rotation normally clears by itself
without a restart.

**What the operator does:**

1. Fetch the current file and compare `SIGNING_KEY`, `WEB_AUTH_ENDPOINT`, and
   `NETWORK_PASSPHRASE` with the last trusted values:
   ```sh
   curl --fail --silent --show-error \
     "https://<anchor-home-domain>/.well-known/stellar.toml"
   ```
2. **Before restarting the API, confirm the rotation out of band with the
   anchor using previously verified contact details.** A changed key is also
   what a compromised domain or TOML looks like; the fetched file alone is not
   proof. Do not use contact details that appear only in the new TOML.
3. Only after the anchor confirms the change, wait for discovery to refresh
   (a few minutes) and have affected sellers reconnect. If challenges are still
   rejected after the refresh window, restart the API instances so
   `AnchorDiscovery` reloads the SEP-1 file, and confirm the service is
   healthy.

**What the operator must not do:** Do not restart merely because the TOML
changed (discovery refreshes itself), disable challenge verification, accept an unverified SEP-10
transaction, or manually copy a new key into application state. Do not delete
valid seller sessions as a substitute for discovery reload.

**Who to contact:** The configured anchor's operations or security team for
out-of-band key-rotation confirmation; the Quay incident lead if the key is
genuine but verification or service recovery still fails.

### Seller changed wallet

**Symptom:** The new wallet is a different `sellers` row because
`sellers.wallet` is unique. Until the new seller reconnects, SEP-12 calls
return HTTP 403 `{"error":"anchor_auth_required"}`. A successful reconnect
logs `anchor.sep10.seller_auth.ok`. `SellerAnchorAuth.live` in
`packages/offramp/src/anchor-session.ts` ignores a session issued to the old
account, and `reusableCustomerId` in `packages/offramp/src/kyc.ts` re-queries
the anchor by the new account instead of reusing the old customer id.

**What Quay does automatically:** Quay does not migrate the old session,
customer id, or KYC profile to the new wallet. The anchor sees a new customer
after the new wallet authenticates. Existing in-flight off-ramp jobs retain
their stored seller id and account and continue to be polled under that
identity while the old wallet's anchor session remains valid.

**What the operator does:** Confirm the wallet change was intentional. Ask
the seller to reconnect with the new wallet and submit KYC there; there is no
operator database action for an ordinary wallet change.

**What the operator must not do:** Do not overwrite the old seller's wallet,
move `anchor_sessions`, `seller_kyc`, or anchor customer ids between sellers,
or alter in-flight jobs. A new anchor customer is intentional, not evidence
of data loss.

**Who to contact:** The seller for confirmation and reconnection. Contact
the anchor only if it does not treat the new wallet as a new customer or
reports a customer-id conflict.

## Watcher stuck

Symptom: payments are landing on-chain but links aren't transitioning to
`paid`.

1. Check server logs for `watcher account ... error` (per-account errors are
   caught and logged, not fatal - see `WatcherLoop.runOnce` in
   `apps/api/src/worker/watcher-loop.ts`) or `watcher tick error` (a
   loop-level failure).
2. Compare the stored cursor for the affected account against reality:
   ```sql
   SELECT * FROM watcher_cursors WHERE account = '<destination address>';
   ```
   A cursor that hasn't advanced (`updated_at` stale) despite on-chain
   activity on that account points at a stuck poll - check Horizon/RPC
   reachability from the Render instance.
3. The watcher only starts watching an account from "now" the first time it
   sees it (no history replay - see the `cursor === null` branch). If a link
   was created for an account the watcher hadn't seen before, and a payment
   landed in the same tick the cursor was first seeded, that specific payment
   is intentionally skipped by design, not a bug - it will need to be
   reconciled manually (check the transaction on Horizon, verify the memo
   against the link's `reference`, and update the link's status directly if
   confirmed).
4. If the whole loop appears dead (no watcher log lines at all across every
   account), the process itself may have crashed or Render may have spun the
   free-tier instance down (see the `plan:` comments in `render.yaml` and
   `render.mainnet.yaml` - starter keeps it awake) - check the Render service's process status
   directly.

## Telemetry rate-unit repair (one-off, issue 5.21)

`offramp_telemetry.quoted_rate` written before the 5.21 fix stored the raw
SEP-38 `price` (sell per buy) for real anchors, while every other rate in the
dataset is target-per-source — which made the summary's spread meaningless
for those rows. The adapters now write target-per-source; existing rows are
repaired once with:

```bash
# Against the deployment's DATABASE_URL / DATABASE_AUTH_TOKEN:
node apps/api/scripts/fix-telemetry-rate-units.mjs           # dry run (default)
node apps/api/scripts/fix-telemetry-rate-units.mjs --apply   # write
```

Dry-run first, always: the script prints every row it would invert. Mock rows
are never touched (they were already in the right unit). **Run `--apply` at
most once per database** — the column carries no unit tag, so a second apply
would invert the values back to wrong. Historical `fee_amount` on pre-fix
non-mock rows was computed across the mixed units and stays unreliable; the
script deliberately does not rewrite it.

## Legacy shared-account rows (issue 4.18)

Before withdrawals ran per seller, every seller authenticated to the anchor as
one platform account. The fix added nullable columns and left old rows NULL:
`offramp_jobs.seller_id` / `account` and `seller_kyc.account`. The runtime is
safe with them (a legacy job cannot be polled, so its link is failed as
`job_state_lost`; a legacy KYC row's `customer_id` is never reused), but nothing
told an operator what that left behind. This report does.

**When to run it:** once after upgrading a database that predates per-seller
anchor identity, when a seller asks why a cash-out failed as `job_state_lost`,
and before deleting or archiving old `offramp_jobs` rows.

```bash
# Take a backup first, then a dry run (the default; writes nothing):
pnpm db:backup
pnpm --filter @checkout/api exec tsx scripts/report-legacy-anchor-rows.ts
pnpm --filter @checkout/api exec tsx scripts/report-legacy-anchor-rows.ts --json   # machine-readable
```

It reads `DATABASE_URL` / `DATABASE_AUTH_TOKEN` like the other scripts. It never
decrypts or prints `seller_kyc.fields_encrypted`, and for KYC rows it only says
whether a `customer_id` is still stored, not what it is.

**Reading the output**

- *offramp_jobs*: one entry per job with `seller_id` or `account` NULL, with its
  link's current status and seller, the job status, `external_status` and
  timestamps. Flags:
  - `auto-failed as job_state_lost`: the link is still `offramp_pending`, so the
    poller fails it on its next tick (the anchor lookup throws
    `OffRampJobNotFoundError`).
  - `FUNDS MAY HAVE BEEN SENT`: transfer instructions were surfaced
    (`transfer_notified_at` set) or the anchor reported a post-transfer status
    (`pending_anchor`, `pending_external`, `completed`, ...). This is a
    heuristic from local data; the anchor is the source of truth.
  - `settled: needs reconciliation`: a legacy job that finished. The payout went
    out under the platform account, so check the records line up.
- *seller_kyc*: rows with `account` NULL. `customer_id set` means the row may
  still carry the shared platform customer's id, which another seller's identity
  could have overwritten. The row's encrypted profile is fine to keep.

**Cleaning up** (`--apply` alone is refused; it needs `--confirm` too):

```bash
pnpm --filter @checkout/api exec tsx scripts/report-legacy-anchor-rows.ts --apply --confirm
```

- Legacy `seller_kyc` rows: `customer_id` is cleared and `status` returns to
  `unsubmitted`, so the next sync starts from the seller's own account. The
  encrypted reusable profile is kept.
- Legacy `offramp_jobs` rows: `last_error` is set to `legacy_shared_account`
  where it was empty. Nothing else on the row changes; the rows are the audit
  trail.
- Only legacy rows are touched, and a second `--apply --confirm` changes nothing.
  It prints what it changed.

**A legacy job that had funds sent:** do not retry it from Quay; the job's state
is gone. Contact the anchor with the job id (`job_id` is the anchor's
transaction id) and the platform account. The platform account, not the seller,
is the anchor customer for that transfer, so the anchor must refund or credit
against that customer.

## Stuck `offramp_pending` job

Symptom: a link has been `offramp_pending` far longer than the anchor's
typical settlement time.

1. Find the job: `SELECT * FROM links WHERE status = 'offramp_pending' AND
   offramp_job_id = '<job id or link id>';` (or query by `id` if known).
2. Check the job's status directly against the configured off-ramp adapter
   (the same call `pollCashOuts` makes) rather than only trusting the stored
   `offramp_status`, which only updates on a successful poll.
3. If the adapter reports `settled`/`failed` but the link's `status` column
   didn't update, the poller likely hit a `save()` failure after a
   successful status check - re-run `pollCashOuts` once (e.g. via the API
   process, or a one-off script) rather than editing the row by hand first,
   so the normal state-transition path (and its webhook fire) still runs.
4. If the adapter itself has no record of the job (lost between initiate and
   first poll - rare, but possible across a deploy or crash mid-request),
   this needs manual resolution: verify via the anchor's own dashboard/support
   channel whether the off-ramp actually executed, and manually transition
   the link's status (`offramp_settled` or `offramp_failed`, per
   `packages/core/src/domain/status.ts`'s allowed transitions) to match
   reality. A link in `offramp_failed` does not need a database edit to retry:
   the seller can use "Retry cash-out" on the dashboard (or `POST
   /links/:id/cash-out`), provided the previous job is terminal (see
   `previous_withdrawal_active` in `docs/API.md`).

### Alerting on stuck cash-outs by cause

A growing `pending_cash_outs` has three different causes. The metrics tell them apart
(`GET /metrics`, see `docs/API.md`; panels 13 and 14 in `docs/grafana-dashboard.json`):

| Signal | Meaning | Who acts |
| --- | --- | --- |
| `offramp_jobs_by_external_status{external_status="pending_user_transfer_start"}` stays high | The anchor is holding the job until the seller sends the asset. Sellers are abandoning the transfer step. | Product / support: remind the seller, check the `offramp.transfer_required` webhook was delivered |
| `offramp_jobs_by_external_status{external_status=~"pending_anchor\|pending_external\|pending_stellar"}` stays high | The anchor is processing slowly. | Anchor outage runbook above |
| `rate(anchor_auth_required_total[15m]) > 0` | Sellers have no live anchor session. A step change right after a deploy usually means a JWT secret, `SIGNING_KEY` or anchor domain change invalidated sessions. | See "SEP-1 `SIGNING_KEY` rotated" |

Suggested Prometheus alert rules:

```yaml
- alert: CashOutsAbandonedAtTransferStep
  # Any job parked at pending_user_transfer_start for 24h straight.
  expr: min_over_time(offramp_jobs_by_external_status{external_status="pending_user_transfer_start"}[24h]) > 0
  labels: { severity: ticket }
- alert: AnchorSignInRequiredSpike
  expr: sum(increase(anchor_auth_required_total{route!="poll"}[15m])) > 20
  labels: { severity: page }
```

`route="poll"` increments once per poll tick for each blocked job, so alert on the
other routes for user-driven spikes and graph `poll` to see how many jobs are stuck.
The 24h rule is a coarse "something has been waiting the whole day" signal: the
gauge counts jobs, not their age, so use the job's `updated_at` for per-job detail.

## Reconciliation report (issue 4.32)

A cash-out has three records that should agree: Quay's withdrawal
(`offramp_jobs` + the link's quoted net amount), the seller's on-chain transfer
to the anchor, and the anchor's payout. The report answers "did every withdrawal
get exactly one matching transfer, and did the anchor pay what it quoted?"
Use it when an anchor partner or a seller disputes a payout.

```bash
pnpm --filter @checkout/api reconcile --from 2026-09-01 --to 2026-09-30
pnpm --filter @checkout/api reconcile --from 2026-09-01 --csv out.csv   # also write a CSV
pnpm --filter @checkout/api reconcile --from 2026-09-01 --json          # JSON on stdout
pnpm --filter @checkout/api reconcile --from 2026-09-01 --tolerance 1   # payout_short threshold, percent
```

It is read-only (no database writes) and reads Horizon at the same
`STELLAR_NETWORK` / `HORIZON_URL` the API uses. `--to` covers the whole day and
defaults to now. The exit code is 1 when any job is `transfer_mismatch`,
`no_transfer` or `payout_short`. Output has link, job and seller ids and Stellar
public keys/hashes only: no anchor tokens, payout fields, KYC data or memo values.

Where the data comes from: the seller's browser reports the hash after sending
(`POST /links/:id/cash-out/transfer-sent`, stored as `offramp_jobs.seller_tx_hash`).
That hash is a claim, never proof; the report checks it on Horizon. The anchor's
`amount_in`, `amount_fee` and `stellar_transaction_id` are stored from its SEP-6
transaction each time the job is polled. Amounts are compared as exact decimals.
Jobs older than this feature have no claimed hash and report as `no_transfer` once
completed; that is a gap in the records, not necessarily a missing payment.

| Status | Meaning | What to do |
| --- | --- | --- |
| `matched` | The claimed transfer is on Horizon with the right source, destination, asset, amount and memo, and the payout is within tolerance of the quote. | Nothing. |
| `pending` | Not completed yet (no transfer claimed, or transfer verified and the anchor has not paid). | Wait; see "Stuck `offramp_pending` job" if it lingers. |
| `no_transfer` | The anchor completed (or the job failed) but no transfer hash was ever reported. | Ask the seller for the hash; check the anchor's `stellar_transaction_id` on a Horizon explorer. |
| `transfer_mismatch` | A claimed hash differs on the fields listed in `mismatch_fields`: `hash` (not found), `tx_failed`, `destination`, `source`, `asset`, `amount`, `memo`, `anchor_tx_id` (anchor cites a different transaction), `duplicate_claim` (another job claims the same hash). | Compare against the anchor's record; a wrong memo means the anchor may not be able to credit it. |
| `payout_short` | Completed, but `amount_out` is below the quoted net by more than the tolerance (default 0.5%). | Raise with the anchor; `shortfall` and `shortfall_pct` give the exact gap. |
| `failed_after_transfer` | The transfer is on-chain but the anchor withdrawal failed or was refunded. | Confirm the refund reached the seller. |
| `status_drift` | The anchor says `completed` but the local job is not `settled`. | Run the poller once (see "Stuck `offramp_pending` job"). |
| `unverified` | Could not decide: Horizon unreachable, no stored deposit instructions and the anchor does not cite the hash, or the quote/payout amount is missing. See `detail` and `unchecked`. | Re-run later, or check by hand. |

## KYC and Identity Data Retention Policy (NDPA Compliance)

The Nigeria Data Protection Act 2023 (NDPA) requires that personal identity data is not kept longer than necessary for its purpose. To minimize exposure in the event of credential compromise, Quay implements an automated data retention policy for inactive sellers.

### Retention Inactivity Tracking & Purge Schedule
- **Activity tracking**: A seller's `last_active_at` is updated on wallet login (`POST /auth`), link creation (`POST /links`), and KYC submissions (`PUT /seller/kyc`). Database writes are throttled to at most once per hour per seller.
- **Retention period**: Controlled via `KYC_RETENTION_DAYS` (default `730` days / 2 years). Setting `KYC_RETENTION_DAYS=0` disables the sweep entirely.
- **In-flight protection**: Sellers with links currently in `offramp_pending` status are excluded from purging to avoid disrupting live cash-outs.
- **Purged data** (one atomic transaction per seller, `eraseSellerIdentityLocal`):
  - `seller_kyc` rows (AES-256-GCM encrypted SEP-12 PII fields and customer IDs).
  - `seller_profile` rows (the stored SEP-9 profile).
  - `kyc_consents` and `kyc_disclosure_fields` (consent grants and the history of which field names were sent to an anchor).
  - `anchor_sessions` rows (encrypted anchor auth tokens).
  - `sellers.payout_fields_json` and `sellers.payout_fields_encrypted` (last-used payout bank/account details are cleared to `NULL`).
  - Anchor contact is not attempted (recorded as `anchor_not_contacted`).
- **Kept**: links, payment history and the `pii_audit` access log. The audit log has its own 2-year sweep (`runPiiAuditSweep`, daily) and holds no values, only who read which field names and when.
- **Telemetry & Metrics**:
  - Metrics counter: `quay_kyc_retention_purged_total` tracks total purged sellers.
  - Logs structured event: `{"event": "privacy.retention.purged", "count": N}` with strictly zero PII.

### Who read a seller's identity data

Every read or write of a seller's KYC or profile data through the API, and the cash-out gate's status read, leaves a row in `pii_audit` (actor type `session`, `api_key` or `system`, the action, field names only, the request id; never values). Query it with the telemetry token:

```bash
curl -H "Authorization: Bearer $TELEMETRY_TOKEN" \
  "$API/telemetry/pii-audit?sellerId=<seller id>&limit=50"
```

Pages are newest first; pass the returned `nextCursor` as `cursor` for the next page. A failed audit write never fails the request: it logs `pii_audit.write_failed` and increments `pii_audit_write_failures_total`, so alert on that counter. See docs/API.md for the response shape.

### Operator CLI Usage
Operators can manually trigger or preview the retention sweep using the retention CLI script:

```bash
# Dry run: preview counts of eligible inactive sellers without modifying the database
pnpm --filter @checkout/api exec tsx scripts/kyc-retention.ts --dry-run

# Live run: execute retention purge against configured DATABASE_URL
pnpm --filter @checkout/api exec tsx scripts/kyc-retention.ts
```

## Incident template

Copy this into a new incident doc/issue when something goes wrong:

```markdown
## Incident: <short title>

- **Detected at:** <timestamp, timezone>
- **Detected by:** <person/alert/report>
- **Severity:** <sev1/sev2/sev3 - sev1 = payments/off-ramp fully down or data at risk>
- **Affected:** <API / web / watcher / off-ramp / database>

### Timeline
- <HH:MM> <what happened / was observed / was done>

### Root cause
<once known>

### Resolution
<what fixed it>

### Data impact
- Was any payment record, off-ramp job, or KYC data lost or
  corrupted? If a restore was performed, link to the restore-drill log entry
  above with the real incident's row counts.

### Follow-ups
- [ ] <concrete action item>
```

## PII Breach (NDPA 72-Hour Notification)

If personal data (KYC fields, payout fields, session tokens, seller identity) is exposed, accessed without authorization, or lost:

### 1. Detect & Contain (immediate)

- **Rotate `KYC_ENCRYPTION_KEY`** (issue 4.31; the full procedure is under "Key rotation" above):
  1. Generate new key: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
  2. Set it as `KYC_ENCRYPTION_KEY` in the Render dashboard and move the old value to `KYC_ENCRYPTION_KEY_PREVIOUS`
  3. Deploy, then run `pnpm kyc:rotate-key` to re-encrypt `seller_kyc.fields_encrypted` (see the caveat above for `seller_profile` and `sellers.payout_fields_encrypted`)
  4. Once nothing is left under the old key, remove `KYC_ENCRYPTION_KEY_PREVIOUS`; the compromised key then stops decrypting anything

- **Revoke all anchor sessions** (issue 4.26):
  - `DELETE FROM anchor_sessions;` (or call revocation endpoint per seller)
  - Forces re-authentication; invalidates any stolen SEP-10 JWTs

- **Assess scope**:
  - Which tables/rows affected? (`seller_kyc`, `sellers`, `anchor_sessions`, `kyc_consents`, `link_payments`, `webhookQueue`)
  - How many sellers?
  - What data categories? (KYC fields = high risk; wallet addresses = medium; logs = low)

### 2. Assess Risk (within 24 hours)

- Likelihood of harm to data subjects (identity theft, financial fraud, privacy violation)
- Types of data involved:
  - **High risk**: KYC fields (name, address, ID numbers, financial), payout fields (bank details)
  - **Medium risk**: Wallet addresses, payment history, API key metadata
  - **Low risk**: Logs (secrets and PII are redacted by the pino config in `apps/api/src/logger.ts`, covered by `apps/api/test/logger-redaction.test.ts`), analytics

### 3. Notify (within 72 hours of awareness)

Per NDPA Section 38, notify:

1. **NDPC (Nigeria Data Protection Commission)**:
   - Via breach portal: <https://ndpc.gov.ng>
   - Include: nature of breach, categories of data, approximate number of subjects, likely consequences, measures taken, contact for more info

2. **Affected Sellers** (if high risk):
   - Email with: description of breach, likely consequences, measures taken/advise to mitigate, contact for more info
   - Template: "We detected unauthorized access to your [data categories] on [date]. We have [actions taken]. You should [recommended steps]. Contact [email] for questions."

3. **Anchor(s)** (if their data was involved):
   - Notify anchor's security/contact per their DPA/agreement

4. **Hosting/DB Providers** (Render, Turso):
   - Per DPA obligations; they may have their own notification duties

### 4. Document

- Record in incident log (date, scope, root cause, actions, notifications sent)
- Link to `docs/PRIVACY.md` breach handling section
- Update `docs/PRIVACY.md` if material changes to data map or notice

### 5. Rotate Related Secrets (as needed)

- `WEBHOOK_SECRET_ENCRYPTION_KEY` (if webhook payloads exposed)
- `JWT_SECRET` (if session tokens exposed)
- `SERVER_SIGNING_SECRET` (if signing key exposed)
- `WEBHOOK_SECRET_ENCRYPTION_KEY` rotation: it has no previous-key slot, so follow the "Key rotation" section above (sellers re-issue webhook secrets and reconnect to the anchor)

### 6. Follow-up

- [ ] Root cause analysis
- [ ] Implement mitigations (code, config, process)
- [ ] Update `docs/PRIVACY.md` if data map changed
- [ ] Conduct post-incident review within 14 days
- [ ] Report to board/management per internal policy
