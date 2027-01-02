"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useI18n } from "@/context/I18nContext";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from "lucide-react";

type QueueEntry = {
  id: string;
  reservationId: string;
  branchId: string;
  providerOrganizationId: string;
  note: string | null;
  reportedAt: string;
  reportedByUserId: string;
  reservation: {
    status: string;
    version: number;
    scheduledStartAt: string;
    scheduledEndAt: string;
  };
  eligibleAt: string;
  eligibleNow: boolean;
};

type Outcome = "CONFIRMED_NO_SHOW" | "DISMISSED";

/**
 * The operations queue for reported missed arrivals.
 *
 * This screen exists because the workshop is not allowed to decide a no-show. Without it the
 * only person who could finalise one was someone able to issue an HTTP request by hand, which
 * makes the separation of duties a technicality rather than a working control.
 */
export function ArrivalFailureQueue() {
  const { t, dir } = useI18n();
  const router = useRouter();

  const [entries, setEntries] = useState<QueueEntry[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [refreshTrigger, setRefreshTrigger] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;

    async function executeLoad() {
      try {
        const res = await fetch("/api/v1/staff/arrival-failures", {
          signal,
          headers: { Accept: "application/json" },
          cache: "no-store",
        });

        if (res.status === 401) {
          router.replace("/staff/login");
          return;
        }
        if (res.status === 403) {
          // A signed-in colleague without this permission must be told so, not bounced to a
          // login page they are already past. Only ops supervisors hold reservation:read.
          setForbidden(true);
          return;
        }
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.message || t("ops.noShow.loadFailed"));
        }

        const body = await res.json();
        setEntries(Array.isArray(body.data) ? body.data : []);
        setLoadError(null);
      } catch (err: unknown) {
        if (signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : t("ops.noShow.loadFailed"));
      } finally {
        if (!signal.aborted) setIsLoading(false);
      }
    }

    executeLoad();
    return () => controller.abort();
  }, [router, refreshTrigger, t]);

  const refresh = useCallback(() => {
    setIsLoading(true);
    setLoadError(null);
    setRefreshTrigger((previous) => previous + 1);
  }, []);

  const decide = useCallback(
    async (entry: QueueEntry, outcome: Outcome) => {
      setBusyId(entry.id);
      setActionError(null);
      setNotice(null);
      try {
        const res = await fetch(`/api/v1/staff/reservations/${entry.reservationId}/no-show`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ expectedVersion: entry.reservation.version, outcome }),
        });
        const body = await res.json().catch(() => ({}));

        if (!res.ok) {
          setActionError(body.message || t("ops.noShow.actionFailed"));
          // The row's version or eligibility may have moved under us, so the list is stale
          // whatever went wrong.
          setRefreshTrigger((previous) => previous + 1);
          return;
        }

        setNotice(
          outcome === "CONFIRMED_NO_SHOW"
            ? t("ops.noShow.confirmedNotice")
            : entry.reservation.status === "CONFIRMED"
              ? t("ops.noShow.dismissedNotice")
              : t("ops.noShow.closedNotice")
        );
        setConfirming(null);
        setRefreshTrigger((previous) => previous + 1);
      } catch {
        setActionError(t("ops.noShow.actionFailed"));
      } finally {
        setBusyId(null);
      }
    },
    [t]
  );

  if (forbidden) {
    return (
      <div
        className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-start"
        data-testid="queue-forbidden"
        dir={dir}
      >
        <div className="flex items-start gap-3">
          <ShieldAlert className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
          <div>
            <h2 className="text-sm font-bold text-amber-900">{t("ops.noShow.forbiddenTitle")}</h2>
            <p className="text-xs text-amber-800 mt-1">{t("ops.noShow.forbiddenBody")}</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 text-start" dir={dir}>
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-slate-500">{t("ops.noShow.subtitle")}</p>
        <button
          type="button"
          onClick={refresh}
          className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 hover:text-slate-900"
          data-testid="queue-refresh"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          {t("common.refresh")}
        </button>
      </div>

      {notice ? (
        <p
          className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs font-bold text-emerald-800"
          data-testid="queue-notice"
        >
          {notice}
        </p>
      ) : null}

      {actionError ? (
        <p
          className="rounded-xl bg-rose-50 border border-rose-200 px-3 py-2 text-xs font-bold text-rose-800"
          data-testid="queue-error"
        >
          {actionError}
        </p>
      ) : null}

      {isLoading ? (
        <div className="flex justify-center py-10" data-testid="queue-loading">
          <Loader2 className="w-5 h-5 animate-spin text-slate-400" />
        </div>
      ) : loadError ? (
        <p
          className="rounded-xl bg-rose-50 border border-rose-200 px-3 py-2 text-xs font-bold text-rose-800"
          data-testid="queue-load-error"
        >
          {loadError}
        </p>
      ) : entries.length === 0 ? (
        <p className="py-10 text-center text-xs text-slate-500" data-testid="queue-empty">
          {t("ops.noShow.empty")}
        </p>
      ) : (
        <ul className="space-y-3">
          {entries.map((entry) => (
            <li
              key={entry.id}
              className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3"
              data-testid="queue-row"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <p className="text-xs font-bold text-slate-900 break-all">
                    {entry.reservationId}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    {t("ops.noShow.windowLabel")}{" "}
                    {new Date(entry.reservation.scheduledStartAt).toLocaleString()} —{" "}
                    {new Date(entry.reservation.scheduledEndAt).toLocaleString()}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    {t("ops.noShow.reportedLabel")} {new Date(entry.reportedAt).toLocaleString()}
                  </p>
                </div>

                {entry.reservation.status !== "CONFIRMED" ? (
                  <span
                    className="text-[11px] font-bold text-slate-700 bg-slate-100 rounded-full px-2.5 py-1"
                    data-testid="queue-not-awaiting"
                  >
                    {t("ops.noShow.notAwaiting")}
                  </span>
                ) : entry.eligibleNow ? (
                  <span
                    className="text-[11px] font-bold text-slate-700 bg-slate-100 rounded-full px-2.5 py-1"
                    data-testid="queue-eligible"
                  >
                    {t("ops.noShow.eligible")}
                  </span>
                ) : (
                  /* The server decides eligibility; the screen only reports it. Showing when
                     the grace period ends is the difference between a disabled button that
                     looks broken and one the operator understands. */
                  <span
                    className="text-[11px] font-bold text-amber-800 bg-amber-100 rounded-full px-2.5 py-1"
                    data-testid="queue-in-grace"
                  >
                    {t("ops.noShow.graceUntil")} {new Date(entry.eligibleAt).toLocaleString()}
                  </span>
                )}
              </div>

              {entry.note ? (
                <p
                  className="text-xs text-slate-700 bg-slate-50 rounded-xl px-3 py-2"
                  data-testid="queue-note"
                >
                  {entry.note}
                </p>
              ) : null}

              {confirming === entry.id ? (
                <div
                  className="rounded-xl border border-rose-200 bg-rose-50 p-3 space-y-2"
                  data-testid="queue-confirm"
                >
                  {/* Confirming a no-show is terminal for the booking and revokes the
                      customer's pass, so it is said before the second press, not after. */}
                  <p className="text-[11px] font-bold text-rose-900 flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
                    {t("ops.noShow.confirmExplainer")}
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busyId === entry.id}
                      onClick={() => void decide(entry, "CONFIRMED_NO_SHOW")}
                      className="flex-1 bg-rose-600 text-white rounded-xl py-2 text-xs font-bold disabled:opacity-50"
                      data-testid="queue-confirm-yes"
                    >
                      {busyId === entry.id ? (
                        <Loader2 className="w-4 h-4 animate-spin mx-auto" />
                      ) : (
                        t("ops.noShow.confirmYes")
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirming(null)}
                      className="px-4 text-xs font-bold text-slate-600"
                      data-testid="queue-confirm-no"
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={!entry.eligibleNow || busyId === entry.id}
                    onClick={() => {
                      setActionError(null);
                      setNotice(null);
                      setConfirming(entry.id);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-3.5 py-2 text-xs font-bold text-white disabled:opacity-40 disabled:cursor-not-allowed"
                    data-testid="queue-mark-no-show"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    {t("ops.noShow.markCta")}
                  </button>

                  {/* Dismissal has no grace gate on purpose: clearing a mistaken report should
                      never make the customer wait, and the server allows it at any time. */}
                  <button
                    type="button"
                    disabled={busyId === entry.id}
                    onClick={() => void decide(entry, "DISMISSED")}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-white border border-slate-300 px-3.5 py-2 text-xs font-bold text-slate-700 disabled:opacity-40"
                    data-testid="queue-dismiss"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {t("ops.noShow.dismissCta")}
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
