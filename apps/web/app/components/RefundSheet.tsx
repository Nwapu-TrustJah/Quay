"use client";

/**
 * RefundSheet — issue 5.44.
 *
 * The seller refunds one payment from their own wallet. The server prepares the
 * unsigned transaction (4.59), the wallet signs it here, and the server relays
 * it (4.60). Quay never holds a key.
 *
 * The sheet owns the safety rails the issue asks for:
 *  - full or partial amount, capped by what the payment has left;
 *  - the buyer's destination shown in full, with a required confirmation, and
 *    only ever the one the preflight checked for this amount;
 *  - a required memo (text, number or hash) when the buyer's account is a
 *    SEP-29 deposit account;
 *  - a wallet that must be the link's destination (the seller's wallet), asked
 *    to sign only a transaction that decodes to what is on the screen;
 *  - plain-words handling of wallet rejection, expiry and Horizon refusal;
 *  - a pending state that waits for the ledger to confirm the refund.
 *
 * Once a signed refund has been sent, a missing or unclear reply never brings
 * the form back: the refund may be on its way, and sending another would pay
 * the buyer twice. The only retry is the same signed transaction again.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import {
  fromStroops,
  refundableAmount,
  toStroops,
  validateRefundAmount,
  type AssetRef,
  type Refund,
  type RefundMemoType,
} from "@checkout/core";
import {
  api,
  CheckoutError,
  describeError,
  serverNow,
  type ApiErrorCode,
  type PreparedRefund,
  type RefundPayment,
  type RefundPreflight,
} from "../../lib/api";
import { checkPreparedRefund, memoProblem as memoFormatProblem } from "../../lib/refund-tx";
import { signTransaction } from "../../lib/wallet";
import { useSellerWallet } from "./SessionGate";
import { CheckIcon, CloseIcon, CopyIcon } from "./dashboard/icons";
import { useFocusTrap } from "./useFocusTrap";
import "../sheet.css";

const REFUND_POLL_MS = 3_000;
/** Wait for the seller to stop typing a part amount before checking it. */
const PREFLIGHT_DEBOUNCE_MS = 300;
/** The API releases an unsigned refund this long after preparing it. */
const UNSIGNED_REFUND_TTL_MS = 300_000;
/** A prepared transaction this close to its time bound is not signed again. */
const EXPIRY_MARGIN_MS = 15_000;
/** `payment_rejected` arrives under the code its `reason` maps to. */
const NETWORK_REJECTIONS: ReadonlySet<ApiErrorCode> = new Set([
  "payment_rejected",
  "insufficient_balance",
  "missing_trustline",
  "price_moved",
  "no_path",
]);

type Phase = "loading" | "form" | "submitting" | "pending" | "confirmed" | "failed";

export interface RefundSheetProps {
  linkId: string;
  /** The seller's wallet: the refund transaction's source and the link destination. */
  linkDestination: string;
  asset: AssetRef;
  /** Tests and the link detail page can supply the payments they already have. */
  payments?: RefundPayment[];
  refunds?: Refund[];
  /** Preselect a payment (`<txHash>:<operationId>`), e.g. from a row action. */
  initialPaymentKey?: string;
  /** Tests pass the wallet directly; the dashboard reads it from the session. */
  connectedWallet?: string | null;
  onClose: () => void;
  /** Called once the refund is confirmed on the ledger. */
  onSubmitted?: () => void;
}

function paymentKey(payment: Pick<RefundPayment, "txHash" | "operationId">): string {
  return `${payment.txHash}:${payment.operationId ?? ""}`;
}

function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

function paymentLabel(payment: RefundPayment, asset: AssetRef): string {
  return `${payment.amount} ${asset.code} from ${shortAddress(payment.payer)}`;
}

function preflightMessage(err: unknown): string {
  if (err instanceof CheckoutError) return describeError(err);
  return "Could not check the buyer's account. Try again.";
}

function newIdempotencyKey(): string {
  const uuid = globalThis.crypto?.randomUUID;
  if (typeof uuid === "function") return uuid.call(globalThis.crypto);
  return `refund-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Whether a request ended without telling us what happened, so it may have been
 * carried out. A 4xx (and a switched-off deployment) is an answer; a dropped
 * connection, a timeout, a 5xx or an unreadable body is not.
 */
function noAnswer(err: unknown): boolean {
  if (!(err instanceof CheckoutError)) return true;
  if (err.code === "refunds_disabled") return false;
  return err.status === 0 || err.status === 408 || err.status >= 500;
}

function rejectionMessage(err: CheckoutError): string {
  const reason = typeof err.details.reason === "string" ? err.details.reason.replace(/_/g, " ") : null;
  const codes = err.details.resultCodes as { transaction?: string; operations?: string[] } | undefined;
  const detail = codes?.operations?.length ? codes.operations.join(", ") : codes?.transaction;
  return `Horizon rejected the refund${reason ? ` (${reason})` : ""}${detail ? `: ${detail}` : ""}. No money moved.`;
}

function failureMessage(reason: string | null): string {
  if (reason === "expired_unsigned") return "The signed refund did not reach Quay in time. No money moved.";
  if (reason === "not_found_on_ledger") return "The network never recorded this refund. No money moved.";
  return `The refund failed on the network${reason ? `: ${reason.replace(/_/g, " ")}` : "."}`;
}

export default function RefundSheet({
  linkId,
  linkDestination,
  asset,
  payments: paymentsProp,
  refunds: refundsProp,
  initialPaymentKey,
  connectedWallet,
  onClose,
  onSubmitted,
}: RefundSheetProps) {
  const sessionWallet = useSellerWallet();
  const wallet = connectedWallet ?? sessionWallet;

  const dialogRef = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [payments, setPayments] = useState<RefundPayment[]>(paymentsProp ?? []);
  const [refunds, setRefunds] = useState<Refund[]>(refundsProp ?? []);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [paymentKeyValue, setPaymentKeyValue] = useState<string>(initialPaymentKey ?? "");
  const [mode, setMode] = useState<"full" | "part">("full");
  const [partAmount, setPartAmount] = useState("");
  /** The destination the seller ticked the box for. */
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  const [memo, setMemo] = useState("");
  const [memoType, setMemoType] = useState<RefundMemoType>("text");
  const [memoRequired, setMemoRequired] = useState(false);
  /** The last preflight answer, and which payment and amount it was for. */
  const [check, setCheck] = useState<{ key: string; result?: RefundPreflight; error?: string } | null>(null);
  const [checkAttempt, setCheckAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [copied, setCopied] = useState(false);
  const [txHash, setTxHash] = useState<string | null>(null);
  /** The submit got no clear answer: the refund may or may not be on its way. */
  const [uncertain, setUncertain] = useState(false);
  /** Quay still has the refund as unsigned: the signed one never arrived. */
  const [neverArrived, setNeverArrived] = useState(false);
  /** Prepared but not signed yet, so a cancelled wallet prompt can be retried. */
  const held = useRef<{ requestKey: string; prepared: PreparedRefund } | null>(null);
  /** The same key for a prepare that got no answer, so a retry replays it. */
  const idempotency = useRef<{ requestKey: string; key: string } | null>(null);
  /** The signed refund that was sent, the only thing that may be sent again. */
  const sent = useRef<{ refundId: string; signedXdr: string } | null>(null);

  // The props are the initial data; a later parent render must not refetch.
  const initialPayments = useRef(paymentsProp);
  const initialRefunds = useRef(refundsProp);

  const onSubmittedRef = useRef(onSubmitted);
  onSubmittedRef.current = onSubmitted;

  const submitInFlight = phase === "submitting";
  useFocusTrap(dialogRef, true, () => {
    if (!submitInFlight) onClose();
  });

  // A step change can unmount the focused control. Park focus on the heading.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) headingRef.current?.focus();
  }, [phase]);

  // Load the payments and refunds the sheet needs, unless the caller supplied them.
  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const suppliedPayments = initialPayments.current;
        const suppliedRefunds = initialRefunds.current;
        const [paymentResult, refundResult] = await Promise.all([
          suppliedPayments
            ? Promise.resolve({ payments: suppliedPayments })
            : api.listRefundPayments(linkId),
          suppliedRefunds
            ? Promise.resolve({ refunds: suppliedRefunds })
            : api.listRefunds(linkId).then((result) => ({ refunds: result.refunds })),
        ]);
        if (cancelled) return;
        setPayments(paymentResult.payments.filter((payment) => payment.operationId !== null));
        setRefunds(refundResult.refunds);
        setLoadError(null);
      } catch (e) {
        if (cancelled) return;
        setLoadError(
          e instanceof CheckoutError
            ? describeError(e)
            : "Could not load this link's payments. Close the sheet and try again.",
        );
      } finally {
        if (!cancelled) setPhase("form");
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [linkId]);

  const refundsFor = useCallback(
    (payment: RefundPayment) =>
      refunds.filter(
        (refund) =>
          refund.paymentTxHash === payment.txHash && refund.paymentOperationId === payment.operationId,
      ),
    [refunds],
  );

  const refundableFor = useCallback(
    (payment: RefundPayment) => refundableAmount(payment.amount, refundsFor(payment)),
    [refundsFor],
  );

  const selected = useMemo(
    () => payments.find((payment) => paymentKey(payment) === paymentKeyValue) ?? null,
    [payments, paymentKeyValue],
  );
  const refundable = selected ? refundableFor(selected) : "0";

  // Pick a payment once the list is known: the caller's choice, else the first
  // one that still has something to refund.
  useEffect(() => {
    if (paymentKeyValue || payments.length === 0) return;
    const wanted = initialPaymentKey
      ? payments.find((payment) => paymentKey(payment) === initialPaymentKey)
      : undefined;
    const first = wanted ?? payments.find((payment) => refundableFor(payment) !== "0") ?? payments[0];
    if (first) setPaymentKeyValue(paymentKey(first));
  }, [payments, paymentKeyValue, initialPaymentKey, refundableFor]);

  const walletMatches = wallet !== null && wallet === linkDestination;
  const walletProblem = !wallet
    ? "Connect the seller's wallet to refund."
    : !walletMatches
      ? `The connected wallet must match the link destination. Connected ${shortAddress(wallet)}, but this link pays to ${shortAddress(linkDestination)}.`
      : null;

  /** Why nothing is left, when an unfinished refund is what holds it. */
  const nothingLeft = useMemo(() => {
    const rows = selected ? refundsFor(selected) : [];
    const total = (status: Refund["status"]) =>
      fromStroops(rows.filter((r) => r.status === status).reduce((sum, r) => sum + toStroops(r.amount), 0n));
    const unsigned = rows.filter((r) => r.status === "prepared");
    if (unsigned.length > 0) {
      const freeAt = new Date(Math.max(...unsigned.map((r) => r.createdAt)) + UNSIGNED_REFUND_TTL_MS);
      return `A refund of ${total("prepared")} ${asset.code} is waiting to be signed. If nobody signs it, it frees up at ${freeAt.toLocaleTimeString()}.`;
    }
    if (rows.some((r) => r.status === "submitted")) {
      return `A refund of ${total("submitted")} ${asset.code} is on its way to the buyer.`;
    }
    return "This payment has nothing left to refund.";
  }, [selected, refundsFor, asset.code]);

  const amountProblem = useMemo(() => {
    if (!selected) return "Choose a payment to refund.";
    if (refundable === "0") return nothingLeft;
    if (mode === "full") return null;
    const value = partAmount.trim();
    if (!value) return "Enter the amount to refund.";
    const result = validateRefundAmount(value, refundable);
    if (result.ok) return null;
    switch (result.reason) {
      case "invalid_amount":
        return "Enter a valid amount, for example 4.50.";
      case "not_positive":
        return "Enter an amount greater than zero.";
      case "too_many_decimals":
        return "Use at most 7 decimal places.";
      case "exceeds_refundable":
        return `That is more than the ${refundable} ${asset.code} still refundable for this payment.`;
    }
  }, [selected, refundable, nothingLeft, mode, partAmount, asset.code]);

  const chosenAmount = mode === "full" ? refundable : partAmount.trim();
  const checkKey = selected && !amountProblem ? `${paymentKeyValue}|${chosenAmount}` : null;

  // Ask about the amount that would actually be sent, whenever it changes.
  useEffect(() => {
    if (!checkKey) return;
    let cancelled = false;
    setCheck(null);
    const timer = setTimeout(
      () => {
        api
          .refundPreflight(linkId, paymentKeyValue, chosenAmount)
          .then((result) => {
            if (cancelled) return;
            setCheck({ key: checkKey, result });
            setMemoRequired(result.memoRequired);
          })
          .catch((e: unknown) => {
            if (!cancelled) setCheck({ key: checkKey, error: preflightMessage(e) });
          });
      },
      mode === "part" ? PREFLIGHT_DEBOUNCE_MS : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [linkId, paymentKeyValue, chosenAmount, checkKey, mode, checkAttempt]);

  const current = check && check.key === checkKey ? check : null;
  // Nothing but a successful preflight names a destination.
  const destination = current?.result?.destination ?? null;
  const confirmed = destination !== null && confirmedFor === destination;
  const memoValue = memo.trim();
  const memoIssue = memoRequired ? memoFormatProblem(memoValue, memoType) : null;
  const canSubmit =
    phase === "form" &&
    !loadError &&
    Boolean(selected) &&
    !amountProblem &&
    destination !== null &&
    confirmed &&
    !memoIssue &&
    !walletProblem;

  async function copyDestination() {
    if (!destination) return;
    try {
      await navigator.clipboard.writeText(destination);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    } catch {
      // The address stays selectable when the browser refuses clipboard access.
    }
  }

  const reloadRefunds = useCallback(async () => {
    try {
      setRefunds((await api.listRefunds(linkId)).refunds);
    } catch {
      // The old list stays; the API refuses anything it would no longer allow.
    }
  }, [linkId]);

  function startAgain() {
    held.current = null;
    idempotency.current = null;
    sent.current = null;
    setExpired(false);
    setError(null);
    setTxHash(null);
    setUncertain(false);
    setNeverArrived(false);
    setPhase("form");
    void reloadRefunds();
  }

  /** A refusal: the API answered, and nothing was sent or the network said no. */
  function handleFailure(e: unknown) {
    setPhase("form");
    if (!(e instanceof CheckoutError)) {
      setError(e instanceof Error ? e.message : "The refund could not be sent. Please try again.");
      return;
    }
    if (e.code === "refund_expired") {
      held.current = null;
      setExpired(true);
      setError("That prepared refund expired before it was signed. Start again to prepare a new one.");
      return;
    }
    if (NETWORK_REJECTIONS.has(e.code)) {
      held.current = null;
      setError(rejectionMessage(e));
      void reloadRefunds();
      return;
    }
    if (["transaction_mismatch", "source_mismatch", "invalid_operations", "refund_not_prepared"].includes(e.code)) {
      held.current = null;
      setExpired(true);
    }
    if (e.code === "refund_destination_cannot_receive" && e.details.reason === "memo_required") setMemoRequired(true);
    if (e.code === "refund_exceeds_refundable") void reloadRefunds();
    setError(describeError(e));
  }

  async function send(refundId: string, signedXdr: string) {
    sent.current = { refundId, signedXdr };
    held.current = null;
    setPhase("submitting");
    setNeverArrived(false);
    try {
      const answer = await api.submitRefund(linkId, refundId, signedXdr);
      setTxHash(answer.txHash);
      setUncertain(answer.outcome === "unknown");
      setPhase("pending");
    } catch (failure) {
      if (!noAnswer(failure)) throw failure;
      setUncertain(true);
      setPhase("pending");
    }
  }

  async function resend() {
    if (!sent.current) return;
    try {
      await send(sent.current.refundId, sent.current.signedXdr);
    } catch (failure) {
      handleFailure(failure);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit || !wallet || !destination) return;
    setError(null);
    setExpired(false);

    const memoInput = memoRequired ? { memo: memoValue, memoType } : null;
    const requestKey = JSON.stringify([paymentKeyValue, chosenAmount, memoInput]);
    setPhase("submitting");
    try {
      const kept = held.current;
      let prepared =
        kept?.requestKey === requestKey &&
        new Date(kept.prepared.expiresAt).getTime() - serverNow() > EXPIRY_MARGIN_MS
          ? kept.prepared
          : null;
      if (!prepared) {
        if (idempotency.current?.requestKey !== requestKey) {
          idempotency.current = { requestKey, key: newIdempotencyKey() };
        }
        try {
          prepared = await api.prepareRefund(
            linkId,
            { payment: paymentKeyValue, amount: chosenAmount, ...(memoInput ?? {}) },
            idempotency.current.key,
          );
          idempotency.current = null;
        } catch (failure) {
          // An answered refusal is stored under the key; do not replay it.
          if (!noAnswer(failure)) idempotency.current = null;
          throw failure;
        }
        held.current = { requestKey, prepared };
      }

      const difference = await checkPreparedRefund(prepared, {
        source: linkDestination,
        destination,
        amount: chosenAmount,
        asset,
        memo: memoInput ? { value: memoInput.memo, type: memoInput.memoType } : null,
      });
      if (difference) {
        held.current = null;
        setPhase("form");
        setError(`The prepared transaction does not match this screen (${difference}). Nothing was signed.`);
        return;
      }

      let signed: string;
      try {
        signed = await signTransaction(prepared.xdr, wallet);
      } catch {
        setPhase("form");
        setError("The wallet request was cancelled. Nothing was sent.");
        return;
      }

      await send(prepared.refundId, signed);
    } catch (failure) {
      handleFailure(failure);
    }
  }

  // Wait for the ledger to confirm (5.45). A failed poll keeps waiting: the
  // server-side poller still owns the transition, and a transient error is not
  // evidence the refund failed.
  useEffect(() => {
    if (phase !== "pending") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    async function poll() {
      try {
        const { refunds: rows } = await api.listRefunds(linkId);
        if (cancelled) return;
        const row = rows.find((refund) => refund.id === sent.current?.refundId);
        if (row?.status === "confirmed") {
          setTxHash(row.txHash);
          setPhase("confirmed");
          onSubmittedRef.current?.();
          return;
        }
        if (row?.status === "failed") {
          setPhase("failed");
          setError(failureMessage(row.failureReason));
          return;
        }
        setNeverArrived(row?.status === "prepared");
      } catch {
        // Try again on the next tick.
      }
      if (!cancelled) timer = setTimeout(() => void poll(), REFUND_POLL_MS);
    }

    timer = setTimeout(() => void poll(), REFUND_POLL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [phase, linkId]);

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && !submitInFlight && onClose()}>
      <div ref={dialogRef} className="sheet" role="dialog" aria-modal="true" aria-labelledby={headingId}>
        <button type="button" className="sheet__close" onClick={onClose} aria-label="Close" disabled={submitInFlight}>
          <CloseIcon />
        </button>

        <h2 id={headingId} ref={headingRef} tabIndex={-1} data-autofocus>
          {phase === "pending"
            ? uncertain
              ? "Checking whether the refund was sent"
              : "Refund sent, waiting for the network"
            : phase === "confirmed"
              ? "Refund confirmed"
              : "Refund this payment"}
        </h2>

        {phase === "loading" && <p className="card__hint">Loading this link&apos;s payments…</p>}

        {phase === "form" && (
          <form onSubmit={handleSubmit} noValidate>
            <p className="card__hint">
              The money goes back from your wallet to the buyer. You will sign one transaction; Quay never holds your
              key.
            </p>

            {loadError && (
              <div className="err" role="alert">
                {loadError}
              </div>
            )}

            {!loadError && payments.length === 0 && (
              <div className="err" role="alert">
                No recorded payments were found for this link, so there is nothing to refund yet.
              </div>
            )}

            {payments.length > 1 && (
              <div className="field">
                <label htmlFor="rf-payment">Which payment</label>
                <select
                  id="rf-payment"
                  value={paymentKeyValue}
                  onChange={(e) => {
                    setPaymentKeyValue(e.target.value);
                    setMode("full");
                    setPartAmount("");
                    setConfirmedFor(null);
                    setMemo("");
                    setMemoType("text");
                    setMemoRequired(false);
                    setError(null);
                  }}
                >
                  {payments.map((payment) => (
                    <option key={paymentKey(payment)} value={paymentKey(payment)}>
                      {paymentLabel(payment, asset)}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {selected && (
              <>
                <fieldset className="refund-choice">
                  <legend>Amount</legend>
                  <label>
                    <input
                      type="radio"
                      name="rf-mode"
                      value="full"
                      checked={mode === "full"}
                      onChange={() => setMode("full")}
                    />
                    Full — {refundable} {asset.code}
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="rf-mode"
                      value="part"
                      checked={mode === "part"}
                      onChange={() => setMode("part")}
                    />
                    Part
                  </label>
                </fieldset>

                {refundable === "0" && <p className="card__hint">{nothingLeft}</p>}

                {mode === "part" && refundable !== "0" && (
                  <div className="field">
                    <label htmlFor="rf-amount">Amount to refund</label>
                    <input
                      id="rf-amount"
                      className="mono"
                      inputMode="decimal"
                      placeholder={refundable}
                      value={partAmount}
                      onChange={(e) => setPartAmount(e.target.value)}
                      aria-invalid={Boolean(partAmount.trim() && amountProblem)}
                      aria-describedby={amountProblem ? "rf-amount-error" : undefined}
                      autoComplete="off"
                    />
                    <p className="card__hint">
                      Up to {refundable} {asset.code} is still refundable for this payment.
                    </p>
                    {partAmount.trim() && amountProblem && (
                      <p id="rf-amount-error" className="field__error" role="alert">
                        {amountProblem}
                      </p>
                    )}
                  </div>
                )}

                <div className="refund-dest">
                  <span className="refund-dest__label">Refund goes to</span>
                  <code aria-live="polite">
                    {destination ??
                      (checkKey && !current ? "Checking the buyer's account…" : "Shown once the amount is checked")}
                  </code>
                  <button
                    type="button"
                    className="chip"
                    onClick={() => void copyDestination()}
                    aria-label="Copy destination address"
                    disabled={!destination}
                  >
                    {copied ? <CheckIcon /> : <CopyIcon />}
                    {copied ? "Copied" : "Copy"}
                  </button>
                </div>

                {current?.error && (
                  <div className="err" role="alert">
                    {current.error}
                    <button type="button" className="btn btn--ghost btn--sm" onClick={() => setCheckAttempt((n) => n + 1)}>
                      Check again
                    </button>
                  </div>
                )}

                <label className="refund-check">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={!destination}
                    onChange={(e) => setConfirmedFor(e.target.checked ? destination : null)}
                  />
                  <span>I&apos;ve checked this is where the buyer wants the money back</span>
                </label>

                {memoRequired && (
                  <>
                    <div className="field">
                      <label htmlFor="rf-memo">Buyer&apos;s deposit memo</label>
                      <input
                        id="rf-memo"
                        className="mono"
                        value={memo}
                        onChange={(e) => setMemo(e.target.value)}
                        aria-required="true"
                        aria-invalid={Boolean(memoValue && memoIssue)}
                        aria-describedby="rf-memo-hint"
                        inputMode={memoType === "id" ? "numeric" : undefined}
                        autoComplete="off"
                      />
                      <p id="rf-memo-hint" className="card__hint refund-memo-hint">
                        This account needs a memo to credit the refund. Exchanges use it to find the right deposit —
                        ask the buyer for the memo shown on their deposit address, and its type.
                      </p>
                      {memoIssue && (
                        <p className="field__error" role="alert">
                          {memoValue ? memoIssue : "Add the buyer's deposit memo before sending."}
                        </p>
                      )}
                    </div>
                    <div className="field">
                      <label htmlFor="rf-memo-type">Memo type</label>
                      <select
                        id="rf-memo-type"
                        value={memoType}
                        onChange={(e) => setMemoType(e.target.value as RefundMemoType)}
                      >
                        <option value="text">Text (MEMO_TEXT)</option>
                        <option value="id">Number (MEMO_ID)</option>
                        <option value="hash">Hash (MEMO_HASH)</option>
                      </select>
                    </div>
                  </>
                )}

                {walletProblem && (
                  <div className="err" role="alert">
                    {walletProblem}
                  </div>
                )}

                {error && (
                  <div className="err" role="alert">
                    {error}
                    {expired && (
                      <button type="button" className="btn btn--ghost btn--sm" onClick={startAgain} style={{ marginTop: 10 }}>
                        Start again
                      </button>
                    )}
                  </div>
                )}

                <div className="sheet__actions">
                  <button type="button" className="btn btn--ghost" onClick={onClose} disabled={submitInFlight}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn--primary" disabled={!canSubmit}>
                    {`Refund ${chosenAmount || ""} ${asset.code}`.trim()}
                  </button>
                </div>
              </>
            )}

            {!selected && !loadError && payments.length > 0 && (
              <div className="err" role="alert">
                Choose a payment with something left to refund.
              </div>
            )}

            {!selected && (
              <div className="sheet__actions" style={{ marginTop: 12 }}>
                <button type="button" className="btn btn--ghost" onClick={onClose} disabled={submitInFlight}>
                  Close
                </button>
              </div>
            )}
          </form>
        )}

        {phase === "submitting" && (
          <div role="status">
            <p className="card__hint">Preparing the refund and waiting for your wallet…</p>
          </div>
        )}

        {phase === "pending" && (
          <div role="status">
            {uncertain ? (
              <p className="card__hint">
                There was no clear answer. Don&apos;t refund this payment again: this refund may already be on its way.
                Checking can take up to 10 minutes.
              </p>
            ) : (
              <p className="card__hint">
                The transaction was accepted. Quay is watching the ledger and will mark the refund confirmed when it
                settles. You can close this window; nothing else is needed from your wallet.
              </p>
            )}
            {neverArrived && (
              <p className="card__hint">
                Quay has not received the signed refund. You can send the same one again; it cannot pay twice.
              </p>
            )}
            {txHash && (
              <div className="refund-dest">
                <span className="refund-dest__label">Transaction</span>
                <code>{txHash}</code>
              </div>
            )}
            <div className="sheet__actions">
              <button type="button" className="btn btn--ghost" onClick={onClose}>
                Close
              </button>
              {neverArrived && (
                <button type="button" className="btn btn--primary" onClick={() => void resend()}>
                  Send the same refund again
                </button>
              )}
            </div>
          </div>
        )}

        {phase === "confirmed" && (
          <div>
            <span className="sheet__done" aria-hidden>
              <CheckIcon />
            </span>
            <p className="refund-pending">Refund confirmed on the ledger.</p>
            {txHash && (
              <div className="refund-dest">
                <span className="refund-dest__label">Transaction</span>
                <code>{txHash}</code>
              </div>
            )}
            <div className="sheet__actions">
              <button type="button" className="btn btn--primary" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        )}

        {phase === "failed" && (
          <div>
            <div className="err" role="alert">
              {error ?? "The refund failed on the network."}
            </div>
            <div className="sheet__actions">
              <button type="button" className="btn btn--ghost" onClick={onClose}>
                Close
              </button>
              <button type="button" className="btn btn--primary" onClick={startAgain}>
                Start again
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

