"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useI18n } from "@/context/I18nContext";
import { formatMinorUnits } from "@/lib/money";
import { generateQrMatrix } from "@/lib/qr/qr-code";
import { AlertCircle, Check, Clock, Copy, KeyRound, Loader2, MapPin } from "lucide-react";
import { ComplaintCard } from "@/components/customer/ComplaintCard";
import { ReviewCard } from "@/components/customer/ReviewCard";
import { useCommandId } from "@/components/customer/account/AccountContent";
import { cancelBooking, isUncertain } from "@/lib/customer/account-client";

type Branch = {
  id: string;
  nameEn: string;
  nameAr: string;
  streetAddressEn: string;
  streetAddressAr: string;
  contactPhone: string;
};

type Reservation = {
  id: string;
  status: "CONFIRMED" | "CHECKED_IN" | "COMPLETED" | "CANCELLED" | string;
  version: number;
  scheduledStartAt: string;
  scheduledEndAt: string;
  branch: Branch | null;
  disputeComplaints?: Array<{ id: string }>;
  snapshot: {
    serviceNameEn: string;
    serviceNameAr: string;
    titleEn: string;
    titleAr: string;
    currency: string;
    customerPriceMinor: string;
    normalPriceMinor: string;
  } | null;
};

/** Held in memory only. Neither plaintext is stored anywhere, here or on the server. */
type Revealed =
  | { kind: "pass"; payload: string; fallbackCode: string; validUntil: string }
  | { kind: "code"; code: string; expiresAt: string };

function QrBlock({ payload }: { payload: string }) {
  // The matrix is derived, not fetched, so it costs nothing to recompute and is never cached
  // to disk. Rendered as SVG rather than a raster so it stays sharp for a scanner.
  const matrix = useMemo(() => {
    try {
      return generateQrMatrix(payload);
    } catch {
      return null;
    }
  }, [payload]);
  if (!matrix) return null;
  const size = matrix.length;
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      className="w-48 h-48 mx-auto bg-white"
      shapeRendering="crispEdges"
      role="img"
      aria-label="Check-in pass QR code"
      data-testid="pass-qr"
    >
      {matrix.flatMap((row, r) =>
        row.map((dark, c) =>
          dark ? <rect key={`${r}-${c}`} x={c} y={r} width={1} height={1} fill="#000000" /> : null
        )
      )}
    </svg>
  );
}

/**
 * Seconds left, from the server's own expiry.
 *
 * The clock is read inside the timer callbacks, never during render, and the first reading is
 * deferred rather than taken in the effect body: reading the clock while rendering is impure,
 * and setting state synchronously in an effect cascades. Deferring costs one frame, which
 * nobody can see on a fifteen-minute countdown.
 */
function useCountdown(until: string | null): number | null {
  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => {
    if (!until) return;
    const target = new Date(until).getTime();
    const update = () => setLeft(Math.max(0, Math.floor((target - Date.now()) / 1000)));
    const first = setTimeout(update, 0);
    const timer = setInterval(update, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [until]);
  // Guarded, so a code that was replaced never shows the previous one's remaining time.
  return until ? left : null;
}

export function ReservationsClient() {
  const { t, locale, dir } = useI18n();
  const isAr = locale === "ar";

  const [reservations, setReservations] = useState<Reservation[] | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "signedOut">("loading");
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Record<string, Revealed>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const cancelCommand = useCommandId();

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/reservations", { cache: "no-store" });
      if (res.status === 401) {
        setLoadState("signedOut");
        return;
      }
      if (!res.ok) {
        setLoadError(t("reservations.loadFailed"));
        setLoadState("ready");
        return;
      }
      const body = await res.json();
      setReservations(body.data as Reservation[]);
      setLoadError(null);
      setLoadState("ready");
    } catch {
      setLoadError(t("reservations.loadFailed"));
      setLoadState("ready");
    }
  }, [t]);

  useEffect(() => {
    async function loadOnMount() {
      await load();
    }
    void loadOnMount();
  }, [load]);

  const reveal = async (reservation: Reservation, kind: "pass" | "code") => {
    setBusyId(reservation.id);
    setError(null);
    const path = kind === "pass" ? "pass" : "completion-code";
    try {
      const res = await fetch(`/api/v1/reservations/${reservation.id}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commandId: crypto.randomUUID() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.message ?? t("reservations.revealFailed"));
        return;
      }
      let issued = true;
      if (kind === "pass" && data.pass) {
        setRevealed((current) => ({
          ...current,
          [reservation.id]: {
            kind: "pass",
            payload: data.pass.payload,
            fallbackCode: data.pass.fallbackCode,
            validUntil: data.pass.validUntil,
          },
        }));
      } else if (kind === "code" && data.completionCode) {
        setRevealed((current) => ({
          ...current,
          [reservation.id]: {
            kind: "code",
            code: data.completionCode.code,
            expiresAt: data.completionCode.expiresAt,
          },
        }));
      } else {
        // The server returns each plaintext exactly once. A success with nothing in it means
        // this request replayed an earlier one, and the honest thing is to say so rather than
        // leave a spinner or show a blank card.
        setError(t("reservations.alreadyIssued"));
        issued = false;
      }
      if (issued) await load();
    } catch {
      setError(t("reservations.revealFailed"));
    } finally {
      setBusyId(null);
    }
  };

  const cancel = async (reservation: Reservation) => {
    setBusyId(reservation.id);
    setError(null);
    const commandId = cancelCommand.take(`${reservation.id}:${reservation.version}`);
    try {
      await cancelBooking(reservation.id, { commandId, expectedVersion: reservation.version });
      cancelCommand.settle();
      await load();
    } catch (failure) {
      if (isUncertain(failure)) {
        setError(t("reservations.cancelUncertain"));
      } else {
        // The booking moved on, for example the workshop checked the car in. Show what it is now.
        cancelCommand.settle();
        setError(t("reservations.cancelRefused"));
        await load();
      }
    } finally {
      setBusyId(null);
    }
  };

  const copy = async (value: string, id: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(id);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      // Clipboard access is refused in plenty of ordinary situations. The value is on screen
      // either way, so this is not worth an error message.
    }
  };

  if (loadState === "loading") {
    return (
      <div className="flex items-center justify-center py-24" dir={dir}>
        <Loader2 className="w-8 h-8 animate-spin text-brand-600" aria-label={t("common.loading")} />
      </div>
    );
  }

  if (loadState === "signedOut") {
    return (
      <div
        className="max-w-md mx-auto bg-white rounded-2xl border border-slate-200 p-8 text-center space-y-4"
        dir={dir}
      >
        <KeyRound className="w-10 h-10 mx-auto text-slate-400" />
        <p className="text-sm text-slate-600">{t("reservations.signInPrompt")}</p>
        <Link
          href="/auth/login?returnUrl=%2Freservations"
          className="inline-block bg-brand-600 text-white rounded-xl px-5 py-3 text-sm font-bold"
        >
          {t("reservations.signInCta")}
        </Link>
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto space-y-4 text-start" dir={dir}>
      <h1 className="text-xl font-black text-slate-900">{t("reservations.title")}</h1>

      {(error ?? loadError) ? (
        <div
          className="rounded-2xl p-4 bg-rose-50 text-rose-800 border border-rose-200 text-sm flex items-start gap-2"
          role="status"
          data-testid="reservations-error"
        >
          <AlertCircle className="w-5 h-5 shrink-0" />
          <span>{error ?? loadError}</span>
        </div>
      ) : null}

      {reservations && reservations.length === 0 ? (
        <div
          className="bg-white rounded-2xl border border-slate-200 p-8 text-center space-y-3"
          data-testid="reservations-empty"
        >
          <p className="text-sm text-slate-600">{t("reservations.empty")}</p>
          <Link
            href="/customer/offers"
            className="inline-block bg-brand-600 text-white rounded-xl px-5 py-2.5 text-sm font-bold"
          >
            {t("reservations.browseCta")}
          </Link>
        </div>
      ) : null}

      <ul className="space-y-3">
        {(reservations ?? []).map((reservation) => (
          <ReservationCard
            key={reservation.id}
            reservation={reservation}
            revealed={revealed[reservation.id] ?? null}
            busy={busyId === reservation.id}
            copied={copied}
            isAr={isAr}
            t={t}
            onReveal={reveal}
            onCancel={cancel}
            onComplaintFiled={load}
            onCopy={copy}
          />
        ))}
      </ul>
    </div>
  );
}

function ReservationCard({
  reservation,
  revealed,
  busy,
  copied,
  isAr,
  t,
  onReveal,
  onCancel,
  onComplaintFiled,
  onCopy,
}: {
  reservation: Reservation;
  revealed: Revealed | null;
  busy: boolean;
  copied: string | null;
  isAr: boolean;
  t: (key: string) => string;
  onReveal: (reservation: Reservation, kind: "pass" | "code") => void;
  onCancel: (reservation: Reservation) => void;
  onComplaintFiled: () => Promise<void>;
  onCopy: (value: string, id: string) => void;
}) {
  const secondsLeft = useCountdown(revealed?.kind === "code" ? revealed.expiresAt : null);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const snapshot = reservation.snapshot;
  const start = new Date(reservation.scheduledStartAt);

  return (
    <li
      className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3"
      data-testid="reservation-card"
      data-status={reservation.status}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-bold text-slate-900">
            {snapshot ? (isAr ? snapshot.serviceNameAr : snapshot.serviceNameEn) : "—"}
          </p>
          <p className="text-xs text-slate-500 flex items-center gap-1">
            <Clock className="w-3 h-3" />
            {start.toLocaleString(isAr ? "ar-EG" : "en-EG", {
              // The appointment is at a workshop in Cairo, wherever the phone thinks it is.
              timeZone: "Africa/Cairo",
              dateStyle: "medium",
              timeStyle: "short",
            })}
          </p>
          {reservation.branch ? (
            <p className="text-xs text-slate-500 flex items-center gap-1 mt-0.5">
              <MapPin className="w-3 h-3 shrink-0" />
              <span className="truncate">
                {isAr ? reservation.branch.nameAr : reservation.branch.nameEn} ·{" "}
                {isAr ? reservation.branch.streetAddressAr : reservation.branch.streetAddressEn}
              </span>
            </p>
          ) : null}
        </div>
        {snapshot ? (
          <p className="font-black text-slate-900 shrink-0">
            {formatMinorUnits(
              String(snapshot.customerPriceMinor),
              snapshot.currency,
              isAr ? "ar" : "en"
            )}
          </p>
        ) : null}
      </div>

      {reservation.status === "CONFIRMED" ? (
        <>
          <button
            type="button"
            disabled={busy}
            onClick={() => onReveal(reservation, "pass")}
            className="w-full bg-brand-600 text-white rounded-xl py-3 text-sm font-bold disabled:opacity-50"
            data-testid="show-pass"
          >
            {busy ? (
              <Loader2 className="w-4 h-4 animate-spin mx-auto" />
            ) : revealed?.kind === "pass" ? (
              t("reservations.newPassCta")
            ) : (
              t("reservations.showPassCta")
            )}
          </button>
          {/* Issuing rotates the token, so a second tap invalidates the code already on
              screen. Saying so before the tap avoids a customer at the counter holding a
              pass the scanner has just stopped recognising. */}
          <p className="text-[11px] text-slate-500">{t("reservations.passRotationNote")}</p>
          {confirmingCancel ? (
            <div className="rounded-xl bg-slate-50 p-3 space-y-3">
              <p className="text-sm text-slate-700">{t("reservations.cancelQuestion")}</p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onCancel(reservation)}
                  className="min-h-11 rounded-xl border border-rose-300 px-4 text-sm font-bold text-rose-700 disabled:opacity-50"
                  data-testid="cancel-confirm"
                >
                  {t("reservations.cancelConfirm")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmingCancel(false)}
                  className="min-h-11 rounded-xl border border-slate-300 px-4 text-sm font-bold disabled:opacity-50"
                >
                  {t("reservations.cancelKeep")}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmingCancel(true)}
              className="min-h-11 text-sm font-semibold text-slate-600 underline disabled:opacity-50"
              data-testid="cancel-booking"
            >
              {t("reservations.cancelCta")}
            </button>
          )}
        </>
      ) : null}

      {reservation.status === "CHECKED_IN" ? (
        <ComplaintCard
          reservationId={reservation.id}
          alreadyFiled={(reservation.disputeComplaints ?? []).length > 0}
          onFiled={onComplaintFiled}
        />
      ) : null}

      {["DISPUTED", "RESOLVED_COMPLETED", "RESOLVED_CANCELLED"].includes(reservation.status) ? (
        <p className="text-sm text-slate-700" data-testid="reservation-dispute">
          {t(`complaint.status.${reservation.status}`)}
        </p>
      ) : null}

      {reservation.status === "CANCELLED" ? (
        <p className="text-xs font-bold text-slate-600" data-testid="reservation-cancelled">
          {t("reservations.cancelled")}
        </p>
      ) : null}

      {reservation.status === "CHECKED_IN" ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => onReveal(reservation, "code")}
          className="w-full bg-emerald-600 text-white rounded-xl py-3 text-sm font-bold disabled:opacity-50"
          data-testid="show-code"
        >
          {busy ? (
            <Loader2 className="w-4 h-4 animate-spin mx-auto" />
          ) : revealed?.kind === "code" ? (
            t("reservations.newCodeCta")
          ) : (
            t("reservations.showCodeCta")
          )}
        </button>
      ) : null}

      {reservation.status === "COMPLETED" ? (
        <>
          <p className="text-xs font-bold text-emerald-700" data-testid="reservation-closed">
            {t("reservations.closed")}
          </p>
          <ReviewCard reservationId={reservation.id} />
        </>
      ) : null}

      {revealed?.kind === "pass" && reservation.status === "CONFIRMED" ? (
        <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 space-y-3">
          <QrBlock payload={revealed.payload} />
          <div className="text-center space-y-1">
            <p className="text-[11px] font-bold uppercase tracking-widest text-slate-500">
              {t("reservations.fallbackLabel")}
            </p>
            <div className="flex items-center justify-center gap-2">
              <code
                className="text-lg font-mono font-black tracking-widest"
                data-testid="fallback-code"
              >
                {revealed.fallbackCode}
              </code>
              <button
                type="button"
                onClick={() => onCopy(revealed.fallbackCode, reservation.id)}
                className="text-slate-500"
                aria-label={t("reservations.copy")}
              >
                {copied === reservation.id ? (
                  <Check className="w-4 h-4 text-emerald-600" />
                ) : (
                  <Copy className="w-4 h-4" />
                )}
              </button>
            </div>
            <p className="text-[11px] text-slate-500">{t("reservations.fallbackHint")}</p>
          </div>
        </div>
      ) : null}

      {revealed?.kind === "code" && reservation.status === "CHECKED_IN" ? (
        <div className="rounded-2xl bg-emerald-50 border border-emerald-200 p-4 text-center space-y-2">
          <p className="text-[11px] font-bold uppercase tracking-widest text-emerald-700">
            {t("reservations.codeLabel")}
          </p>
          <p
            className="text-4xl font-mono font-black tracking-[0.3em] text-emerald-900"
            data-testid="completion-code-display"
          >
            {revealed.code}
          </p>
          {/* null is "not read yet", not "expired". Collapsing the two would flash the
              expiry warning under a code that has just been issued. */}
          {secondsLeft === null ? null : secondsLeft > 0 ? (
            <p className="text-xs text-emerald-800" data-testid="code-countdown">
              {t("reservations.expiresIn")} {Math.floor(secondsLeft / 60)}:
              {String(secondsLeft % 60).padStart(2, "0")}
            </p>
          ) : (
            // Expiry is not a failure, and the recovery is one tap: say what to do rather
            // than leaving a dead number on the screen.
            <p className="text-xs font-bold text-rose-700" data-testid="code-expired">
              {t("reservations.codeExpired")}
            </p>
          )}
          <p className="text-[11px] text-emerald-800">{t("reservations.codeHint")}</p>
        </div>
      ) : null}
    </li>
  );
}
