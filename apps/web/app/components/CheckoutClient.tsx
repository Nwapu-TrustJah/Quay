"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { api, serverNow, type LinkWithRequest, type PaymentLink } from "../../lib/api";
import WakingNotice from "./WakingNotice";

const WalletPayButton = dynamic(() => import("./WalletPayButton"), {
  ssr: false,
  loading: () => <div className="status-rail">Loading wallet payment…</div>,
});

const WALLET_PAY_ENABLED = process.env.NEXT_PUBLIC_ENABLE_WALLET_PAY === "true";

// ── Constants ───────────────────────────────────────────────────────────────

/** Link statuses where the payment journey is over (buyer needn't wait). */
const TERMINAL = new Set([
  "paid",
  "expired",
  "cancelled",
  "offramp_pending",
  "offramp_settled",
  "offramp_failed",
]);

/** Terminal statuses that represent a successful payment. */
const SETTLED = new Set(["paid", "offramp_pending", "offramp_settled", "offramp_failed"]);

const BASE_INTERVAL_MS = 4_000;
/** Below this, the countdown turns into a warning — a buyer mid-transfer needs
 *  to know the window is closing, not discover it after signing. */
const EXPIRY_WARNING_MS = 2 * 60_000;
const BACKOFF_MULTIPLIER = 2;
const MAX_FAILURES_BEFORE_BACKOFF = 3;

// ── Human copy per non-settled terminal state ───────────────────────────────

function terminalCopy(status: string): { heading: string; detail: string } {
  switch (status) {
    case "expired":
      return {
        heading: "This payment link has expired",
        detail: "The time window to pay has passed. Please ask the seller for a new link.",
      };
    case "cancelled":
      return {
        heading: "This payment link has been cancelled",
        detail: "The seller cancelled this request. Please contact them if you have questions.",
      };
    default:
      return { heading: "Unavailable", detail: "This link is no longer active." };
  }
}

/** "25" -> "25.00"; "0.4" -> "0.40"; "1.2345" is left alone. A price should
 *  never render with a bare integer, but must never lose precision either. */
function formatAmount(amount: string): string {
  const [whole, fraction = ""] = amount.split(".");
  return fraction.length >= 2 ? amount : `${whole}.${fraction.padEnd(2, "0")}`;
}

/** "9:41", or "0:07". Always mm:ss so the width does not jump every tick. */
function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** The countdown strip shown above the QR while a link is still payable. */
function ExpiryCountdown({ msRemaining }: { msRemaining: number }) {
  const urgent = msRemaining <= EXPIRY_WARNING_MS;
  return (
    <div
      className={urgent ? "status-rail status-rail--warn" : "status-rail"}
      // Announce only in the last two minutes: a screen reader repeating the
      // seconds for a ten-minute window would be unusable.
      aria-live={urgent ? "polite" : "off"}
      style={{ marginBottom: 12 }}
    >
      {urgent ? "⚠ " : "⏳ "}
      Expires in <strong style={{ marginLeft: 4 }}>{formatRemaining(msRemaining)}</strong>
      {urgent ? " — finish your transfer soon" : ""}
    </div>
  );
}

// ── Embed postMessage Communication ─────────────────────────────────────────

/**
 * Resolves the target origin for postMessage to window.parent.
 *
 * When embedded in an iframe on an external merchant website, the parent origin
 * cannot be known statically ahead of time. If `document.referrer` is present and valid,
 * its origin is used as the specific targetOrigin. If referrer is absent (e.g. strict
 * Referrer-Policy), we fall back to "*" because the payload contains only public payment
 * receipt data (linkId, public link summary) and no sensitive credentials or keys.
 */
function resolveTargetOrigin(): string {
  if (typeof document !== "undefined" && document.referrer) {
    try {
      return new URL(document.referrer).origin;
    } catch {
      // invalid referrer URL, fallback
    }
  }
  return "*";
}

function postToParent(message: { type: string; linkId?: string; link?: unknown; error?: string }) {
  if (typeof window === "undefined" || window.parent === window) return;
  const targetOrigin = resolveTargetOrigin();
  window.parent.postMessage(message, targetOrigin);
}

// ── Component ───────────────────────────────────────────────────────────────

export default function CheckoutClient({
  initial,
  embed = false,
  payWith = "any",
}: {
  initial: LinkWithRequest;
  /** Rendered inside the widget's 440x680 iframe (issue 5.10) - drives tighter spacing/QR sizing via `.checkout--embed` (globals.css) and a smaller QR that CSS alone can't produce (the `size` prop is a real pixel value, not stylable). */
  embed?: boolean;
  /** "link-asset" hides the asset choice for this checkout (issue 5.49): the widget's `payWith`, read from `?pay=` by the page. */
  payWith?: "any" | "link-asset";
}) {
  const { request } = initial;
  const [link, setLink] = useState(initial.link);
  const [submittedTxHash, setSubmittedTxHash] = useState<string | null>(null);

  const markSubmitted = useCallback((txHash: string) => {
    setSubmittedTxHash(txHash);
  }, []);
  const walletPayment = { link, request };
  const linkAssetOnly = payWith === "link-asset";

  // Polling state
  const [consecutiveFails, setConsecutiveFails] = useState(0);
  const [stopped, setStopped] = useState(false);
  const intervalMsRef = useRef(BASE_INTERVAL_MS);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pollingRef = useRef(false);
  // A status request is out right now (issue 5.42): drives the waking notice.
  const [requestPending, setRequestPending] = useState(false);

  // ── Expiry countdown ─────────────────────────────────────────────────────

  // Ticks once a second so the countdown moves; the value itself is derived
  // from serverNow() rather than stored, so a clock correction from any
  // response is picked up on the next tick.
  const [, forceTick] = useState(0);
  const expiresAt = link.expiresAt ?? null;

  const msRemaining = expiresAt === null ? null : expiresAt - serverNow();
  /**
   * Expired by the server's clock, whatever the stored status says.
   *
   * The sweep that flips `active` to `expired` runs on the watcher tick, so
   * there is a window where a link is past its deadline and still stored as
   * active. Rendering a payable QR in that window invites a payment the seller
   * has already stopped expecting, so the deadline wins over the status.
   */
  const expiredByClock = msRemaining !== null && msRemaining <= 0;

  const isTerminal = TERMINAL.has(link.status) || expiredByClock;
  const isSettled = SETTLED.has(link.status);

  useEffect(() => {
    if (expiresAt === null || isSettled || TERMINAL.has(link.status)) return;
    const id = setInterval(() => forceTick((n) => n + 1), 1_000);
    return () => clearInterval(id);
  }, [expiresAt, isSettled, link.status]);
  const consecutiveFailsRef = useRef(0);
  const connectionLost = consecutiveFails >= MAX_FAILURES_BEFORE_BACKOFF;

  // ── Embed postMessage Events (quay:paid, quay:error, quay:closed) ────────

  const postedPaidRef = useRef(false);
  const postedErrorRef = useRef<string | null>(null);

  // Post quay:paid to parent in embed mode (guarded to exactly once per link)
  useEffect(() => {
    if (!embed) return;
    if (isSettled && !postedPaidRef.current) {
      postedPaidRef.current = true;
      postToParent({
        type: "quay:paid",
        linkId: link.id,
        link: link as unknown as Record<string, unknown>,
      });
    }
  }, [embed, isSettled, link]);

  // Post quay:error to parent in embed mode for terminal errors
  useEffect(() => {
    if (!embed || isSettled) return;

    if (link.status === "cancelled") {
      if (postedErrorRef.current !== "cancelled") {
        postedErrorRef.current = "cancelled";
        postToParent({
          type: "quay:error",
          linkId: link.id,
          error: "cancelled",
        });
      }
    } else if (link.status === "expired" || expiredByClock) {
      if (postedErrorRef.current !== "expired") {
        postedErrorRef.current = "expired";
        postToParent({
          type: "quay:error",
          linkId: link.id,
          error: "expired",
        });
      }
    } else if (connectionLost) {
      if (postedErrorRef.current !== "connection_lost") {
        postedErrorRef.current = "connection_lost";
        postToParent({
          type: "quay:error",
          linkId: link.id,
          error: "connection_lost",
        });
      }
    } else if (postedErrorRef.current === "connection_lost") {
      // Reset if connection restored on manual retry
      postedErrorRef.current = null;
    }
  }, [embed, isSettled, link.id, link.status, expiredByClock, connectionLost]);

  // Close action for embed mode
  const handleClose = useCallback(() => {
    if (!embed) return;
    postToParent({
      type: "quay:closed",
      linkId: link.id,
    });
  }, [embed, link.id]);

  // ── Poll ──────────────────────────────────────────────────────────────────

  /** Returns the newly fetched link on success, or null on failure. */
  const poll = useCallback(async (): Promise<PaymentLink | null> => {
    if (pollingRef.current) return null; // prevent concurrent calls
    pollingRef.current = true;
    setRequestPending(true);
    try {
      const next = await api.getLink(link.id);
      consecutiveFailsRef.current = 0;
      setConsecutiveFails(0);
      setStopped(false);
      intervalMsRef.current = BASE_INTERVAL_MS;
      setLink(next.link);
      return next.link;
    } catch {
      consecutiveFailsRef.current += 1;
      const fails = consecutiveFailsRef.current;
      setConsecutiveFails(fails);
      if (fails >= MAX_FAILURES_BEFORE_BACKOFF) {
        intervalMsRef.current = BASE_INTERVAL_MS * BACKOFF_MULTIPLIER;
        setStopped(true);
      }
      return null;
    } finally {
      pollingRef.current = false;
      setRequestPending(false);
    }
  }, [link.id]);

  // Sync backoff interval when consecutiveFails changes.
  useEffect(() => {
    if (consecutiveFails >= MAX_FAILURES_BEFORE_BACKOFF) {
      intervalMsRef.current = BASE_INTERVAL_MS * BACKOFF_MULTIPLIER;
      setStopped(true);
    }
  }, [consecutiveFails]);

  // ── Retry (manual, from "lost contact" screen) ────────────────────────────

  const retry = useCallback(() => {
    consecutiveFailsRef.current = 0;
    setConsecutiveFails(0);
    setStopped(false);
    intervalMsRef.current = BASE_INTERVAL_MS;
    // The interval loop will restart via the effect below when stopped flips to false.
  }, []);

  // ── Polling interval ─────────────────────────────────────────────────────

  useEffect(() => {
    if (isTerminal || stopped) return;
    let cancelled = false;

    // Fire immediately, and if it immediately returns a terminal status, clear timers.
    poll().then((firstLink) => {
      if (cancelled) return;
      if (firstLink && TERMINAL.has(firstLink.status)) {
        if (timerRef.current) clearTimeout(timerRef.current);
      }
    });

    const scheduleNext = () => {
      if (cancelled) return;
      if (consecutiveFailsRef.current >= MAX_FAILURES_BEFORE_BACKOFF) return;

      timerRef.current = setTimeout(() => {
        if (cancelled) return;
        poll().then((newLink) => {
          if (cancelled) return;
          // Stop if the returned link reached a terminal status (settled or expired).
          if (newLink && TERMINAL.has(newLink.status)) {
            return;
          }
          // Stop if consecutive failures reached the backoff/lost contact limit.
          if (consecutiveFailsRef.current >= MAX_FAILURES_BEFORE_BACKOFF) {
            return;
          }
          // Re-arm for the next poll attempt (on success, transient failure, or skipped poll).
          scheduleNext();
        });
      }, intervalMsRef.current);
    };

    scheduleNext();

    return () => {
      cancelled = true;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [link.id, link.status, isTerminal, stopped, poll]);

  // ── RENDER: Settled (paid / offramp) ─────────────────────────────────────

  if (isSettled) {
    return (
      <div className={embed ? "checkout checkout--embed" : "checkout"}>
        <div className="settled-check" aria-hidden>
          ✓
        </div>
        <div className="settled">Payment received</div>
        <p className="muted" style={{ marginTop: 8 }}>
          {link.paidAmount ?? link.amount} {link.asset.code} settled to the merchant.
        </p>
        <div className="memo-note" style={{ marginTop: 24 }}>
          <div className="k">Transaction</div>
          <div className="v">{link.txHash ?? "confirmed on-chain"}</div>
        </div>
        {embed && (
          <button
            type="button"
            className="btn btn--ghost btn--block"
            style={{ marginTop: 20 }}
            onClick={handleClose}
          >
            Close
          </button>
        )}
      </div>
    );
  }

  // ── RENDER: Optimistic submission -----------------------------------------

  if (submittedTxHash) {
    return (
      <div className={embed ? "checkout checkout--embed" : "checkout"}>
        <div className="status-icon" aria-hidden>
          ✓
        </div>
        <div className="error-heading">Payment submitted</div>
        <p className="muted" style={{ marginTop: 8 }}>
          Your wallet signed the payment. Waiting for the Stellar network to confirm it.
        </p>
        <div className="memo-note" style={{ marginTop: 24 }}>
          <div className="k">Submission</div>
          <div className="v">{submittedTxHash}</div>
        </div>
        <div className="status-rail">
          <span className="spinner" aria-hidden />
          Waiting for confirmation…
        </div>
      </div>
    );
  }

  // ── RENDER: Underpaid ────────────────────────────────────────────────────

  if (link.status === "underpaid") {
    return (
      <div className={embed ? "checkout checkout--embed" : "checkout"}>
        <div className="error-icon" aria-hidden>
          ⚠
        </div>
        <div className="error-heading">Payment too low</div>
        <p className="muted" style={{ marginTop: 8 }}>
          A payment was detected for {link.paidAmount ?? "?"} {link.asset.code} but the requested
          amount is {link.amount} {link.asset.code}. Please send the remaining amount to complete the
          payment, or contact the seller.
        </p>
        <div className="memo-note" style={{ marginTop: 24 }}>
          <div className="k">Transaction</div>
          <div className="v">{link.txHash ?? "confirmed on-chain"}</div>
        </div>
        {WALLET_PAY_ENABLED && (
          <WalletPayButton initial={walletPayment} linkAssetOnly={linkAssetOnly} onSubmitted={markSubmitted} />
        )}
      </div>
    );
  }

  // ── RENDER: Other terminal (expired / cancelled) ─────────────────────────

  if (link.status === "expired" || link.status === "cancelled" || expiredByClock) {
    const copy = terminalCopy(link.status === "cancelled" ? "cancelled" : "expired");
    return (
      <div className={embed ? "checkout checkout--embed" : "checkout"}>
        <div className="error-icon" aria-hidden>
          {link.status === "cancelled" ? "✕" : "⏰"}
        </div>
        <div className="error-heading">{copy.heading}</div>
        <p className="muted" style={{ marginTop: 8 }}>
          {copy.detail}
        </p>
        <div className="memo-note" style={{ marginTop: 24 }}>
          <div className="k">Reference</div>
          <div className="v">{link.reference}</div>
        </div>
        {embed && (
          <button
            type="button"
            className="btn btn--ghost btn--block"
            style={{ marginTop: 20 }}
            onClick={handleClose}
          >
            Close
          </button>
        )}
      </div>
    );
  }

  // ── RENDER: Connection lost ──────────────────────────────────────────────

  if (connectionLost) {
    return (
      <div className={embed ? "checkout checkout--embed" : "checkout"}>
        <div className="error-icon" aria-hidden>
          ⚡
        </div>
        <div className="error-heading">We&apos;ve lost contact with the payment service</div>
        <p className="muted" style={{ marginTop: 8 }}>
          Don&apos;t worry — if you already sent a payment it will still be matched. Check back in a
          moment.
        </p>
        <div style={{ marginTop: 20, display: "flex", gap: 12 }}>
          <button className="btn btn--primary" onClick={retry}>
            Try again
          </button>
          {embed && (
            <button type="button" className="btn btn--ghost" onClick={handleClose}>
              Close
            </button>
          )}
        </div>
      </div>
    );
  }

  // ── RENDER: Active — waiting for payment ─────────────────────────────────

  return (
    <div className={embed ? "checkout checkout--embed" : "checkout"}>
      <div className="merchant">Pay merchant</div>
      <p className="title">{link.title}</p>

      <div className="amount-hero">
        {formatAmount(link.amount)}
        <span className="asset">{link.asset.code}</span>
      </div>

      {msRemaining !== null && <ExpiryCountdown msRemaining={msRemaining} />}

      <div className="qr-wrap">
        <QRCodeSVG value={request.uri} size={embed ? 140 : 180} fgColor="#0b0f14" bgColor="#ffffff" level="M" />
      </div>
      <p className="muted" style={{ fontSize: 13 }}>
        Scan with a Stellar wallet, or
      </p>

      {WALLET_PAY_ENABLED && (
        <WalletPayButton
          initial={walletPayment}
          linkAssetOnly={linkAssetOnly}
          disabled={Boolean(submittedTxHash)}
          onSubmitted={markSubmitted}
        />
      )}

      <a
        className="btn btn--primary btn--block"
        href={request.uri}
        style={{ marginTop: 12 }}
      >
        Open in wallet
      </a>

      {request.memo && (
        <div className="memo-note">
          <div className="k">Memo — must be included</div>
          <div className="v">{request.memo}</div>
          <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
            Your wallet must send this memo so the payment can be matched. The link above sets it for
            you.
          </p>
        </div>
      )}

      <div className="status-rail">
        <span className="spinner" aria-hidden />
        Waiting for payment…
      </div>

      <WakingNotice pending={requestPending} />

      {consecutiveFails > 0 && (
        <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>
          Having trouble reaching the payment service. Attempt {consecutiveFails}.
        </p>
      )}
    </div>
  );
}
