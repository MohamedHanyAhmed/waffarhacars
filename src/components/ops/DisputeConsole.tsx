"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, RefreshCw, ShieldAlert } from "lucide-react";
import { useI18n } from "@/context/I18nContext";
import { formatMinorUnits } from "@/lib/money";
import {
  DISPUTE_TEXT_MAX,
  DISPUTE_TEXT_MIN,
  DisputeQueueSchema,
  type ComplaintAccount,
  type DisputeQueue,
  type DisputedVisit,
} from "@/lib/dispute/queue-contract";

type Outcome = "RESOLVED_COMPLETED" | "RESOLVED_CANCELLED";
type Notice = "openedNotice" | "dismissedNotice" | "decidedNotice";
type Panel = { reservationId: string; kind: "open" | "dismiss" } | null;

/** Refusals with their own explanation. Anything else shows the general message. */
const EXPLAINED = new Set([
  "VERSION_CONFLICT",
  "RESERVATION_NOT_DISPUTABLE",
  "DISPUTE_ALREADY_OPEN",
  "DISPUTE_ALREADY_RESOLVED",
  "NO_COMPLAINT_ON_FILE",
]);

const OUTCOMES: readonly Outcome[] = ["RESOLVED_COMPLETED", "RESOLVED_CANCELLED"];
const cardClass = "rounded-2xl border border-slate-200 bg-white p-4 space-y-4";
const plainButton =
  "min-h-11 rounded-xl border border-slate-300 bg-white px-4 text-sm font-bold text-slate-700 disabled:opacity-50";
const darkButton =
  "min-h-11 rounded-xl bg-slate-900 px-4 text-sm font-bold text-white disabled:opacity-50";

/**
 * Where operations reads both sides of a visit that went wrong, and decides it.
 *
 * The customer and the workshop can only file; opening and deciding a case belongs to someone
 * with nothing riding on the answer.
 */
export function DisputeConsole() {
  const { t, dir } = useI18n();
  const router = useRouter();
  const [queue, setQueue] = useState<DisputeQueue | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "forbidden" | "failed">(
    "loading"
  );
  const [panel, setPanel] = useState<Panel>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/staff/disputes", { cache: "no-store" });
      if (res.status === 401) {
        router.replace("/staff/login");
        return;
      }
      if (res.status === 403) {
        setLoadState("forbidden");
        return;
      }
      if (!res.ok) throw new Error("load");
      const parsed = DisputeQueueSchema.safeParse(await res.json());
      if (!parsed.success) throw new Error("shape");
      setQueue(parsed.data);
      setLoadState("ready");
    } catch {
      // An old list must not pass for the current one, and an empty one would be a lie.
      setQueue(null);
      setLoadState("failed");
    }
  }, [router]);

  useEffect(() => {
    async function loadOnMount() {
      await load();
    }
    void loadOnMount();
  }, [load]);

  /** Both sides of one visit are shown, and decided, together. */
  const waiting = useMemo(() => {
    const visits = new Map<
      string,
      { reservationId: string; visit: DisputedVisit; accounts: ComplaintAccount[] }
    >();
    for (const complaint of queue?.pendingComplaints ?? []) {
      const known = visits.get(complaint.reservationId);
      if (known) known.accounts.push(complaint);
      else
        visits.set(complaint.reservationId, {
          reservationId: complaint.reservationId,
          visit: complaint.reservation,
          accounts: [complaint],
        });
    }
    return [...visits.values()];
  }, [queue]);

  const act = async (
    reservationId: string,
    path: "dispute" | "dispute/dismiss" | "dispute/resolve",
    body: Record<string, unknown>,
    done: Notice
  ) => {
    setBusy(true);
    setNotice(null);
    setProblem(null);
    try {
      const res = await fetch(`/api/v1/staff/reservations/${reservationId}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status === 401) {
        router.replace("/staff/login");
        return;
      }
      if (res.ok) {
        setNotice(done);
      } else if (res.status >= 500) {
        setProblem("uncertain");
      } else {
        const data = await res.json().catch(() => ({}));
        setProblem(EXPLAINED.has(data.error) ? `errors.${data.error}` : "actionFailed");
      }
    } catch {
      // No answer is not a refusal: the decision may be recorded. The reloaded list shows it.
      setProblem("uncertain");
    }
    // The question was about the visit as it stood; after a reload it may no longer apply.
    setPanel(null);
    await load();
    setBusy(false);
  };

  if (loadState === "forbidden") {
    return (
      <div
        className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-start flex items-start gap-3"
        data-testid="disputes-forbidden"
        dir={dir}
      >
        <ShieldAlert className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
        <div>
          <h2 className="text-sm font-bold text-amber-900">{t("ops.disputes.forbiddenTitle")}</h2>
          <p className="text-sm text-amber-800 mt-1">{t("ops.disputes.forbiddenBody")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 text-start" dir={dir}>
      <button
        type="button"
        onClick={() => void load()}
        disabled={busy}
        className={`${plainButton} inline-flex items-center gap-2`}
        data-testid="disputes-refresh"
      >
        <RefreshCw className="w-4 h-4" />
        {t("common.refresh")}
      </button>

      {notice ? (
        <p
          role="status"
          className="rounded-xl bg-emerald-50 border border-emerald-200 p-3 text-sm font-bold text-emerald-800"
          data-testid="disputes-notice"
        >
          {t(`ops.disputes.${notice}`)}
        </p>
      ) : null}
      {problem ? (
        <p
          role="alert"
          className="rounded-xl bg-rose-50 border border-rose-200 p-3 text-sm font-bold text-rose-800"
          data-testid="disputes-problem"
        >
          {t(`ops.disputes.${problem}`)}
        </p>
      ) : null}

      {loadState === "loading" ? (
        <Loader2
          className="w-6 h-6 mx-auto animate-spin text-slate-400"
          aria-label={t("common.loading")}
        />
      ) : null}
      {loadState === "failed" ? (
        <p
          role="alert"
          className="rounded-xl bg-rose-50 border border-rose-200 p-3 text-sm text-rose-800"
          data-testid="disputes-load-failed"
        >
          {t("ops.disputes.loadFailed")}
        </p>
      ) : null}

      {queue ? (
        <>
          <section className="space-y-3" data-testid="open-cases">
            <h2 className="text-lg font-bold text-slate-900">{t("ops.disputes.casesTitle")}</h2>
            {queue.openCases.length === 0 ? (
              <p className="text-sm text-slate-600">{t("ops.disputes.casesEmpty")}</p>
            ) : (
              <ul className="space-y-3">
                {queue.openCases.map((openCase) => (
                  <li key={openCase.id} className={cardClass} data-testid="open-case">
                    <VisitSummary
                      reservationId={openCase.reservationId}
                      visit={openCase.reservation}
                    />
                    <Accounts accounts={openCase.reservation.disputeComplaints} />
                    <DecisionForm
                      busy={busy}
                      onDecide={(outcome, resolutionNote) =>
                        void act(
                          openCase.reservationId,
                          "dispute/resolve",
                          {
                            expectedVersion: openCase.reservation.version,
                            outcome,
                            resolutionNote,
                          },
                          "decidedNotice"
                        )
                      }
                    />
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="space-y-3" data-testid="pending-complaints">
            <h2 className="text-lg font-bold text-slate-900">{t("ops.disputes.pendingTitle")}</h2>
            {waiting.length === 0 ? (
              <p className="text-sm text-slate-600">{t("ops.disputes.pendingEmpty")}</p>
            ) : (
              <ul className="space-y-3">
                {waiting.map(({ reservationId, visit, accounts }) => {
                  // A case can only begin while the car is at the workshop. After that the
                  // complaint can only be closed, so the screen says so instead of failing.
                  const canOpen = visit.status === "CHECKED_IN";
                  const asking = panel?.reservationId === reservationId ? panel.kind : null;
                  const body = { expectedVersion: visit.version };
                  return (
                    <li key={reservationId} className={cardClass} data-testid="pending-visit">
                      <VisitSummary reservationId={reservationId} visit={visit} />
                      <Accounts accounts={accounts} />
                      {!canOpen ? (
                        <p className="text-sm text-slate-600" data-testid="visit-over">
                          {t("ops.disputes.visitOver")}
                        </p>
                      ) : null}
                      {asking ? (
                        <div
                          className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-3"
                          data-testid="dispute-confirm"
                        >
                          <p className="text-sm text-slate-800">
                            {asking === "open"
                              ? t("ops.disputes.openQuestion")
                              : t("ops.disputes.dismissQuestion")}
                          </p>
                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              disabled={busy}
                              className={darkButton}
                              data-testid="dispute-confirm-yes"
                              onClick={() =>
                                void (asking === "open"
                                  ? act(reservationId, "dispute", body, "openedNotice")
                                  : act(reservationId, "dispute/dismiss", body, "dismissedNotice"))
                              }
                            >
                              {asking === "open"
                                ? t("ops.disputes.openConfirm")
                                : t("ops.disputes.dismissConfirm")}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              className={plainButton}
                              onClick={() => setPanel(null)}
                            >
                              {t("common.cancel")}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-2">
                          {canOpen ? (
                            <button
                              type="button"
                              disabled={busy}
                              className={darkButton}
                              data-testid="dispute-open"
                              onClick={() => setPanel({ reservationId, kind: "open" })}
                            >
                              {t("ops.disputes.openCta")}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            disabled={busy}
                            className={plainButton}
                            data-testid="dispute-dismiss"
                            onClick={() => setPanel({ reservationId, kind: "dismiss" })}
                          >
                            {t("ops.disputes.dismissCta")}
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}

function useCairoTime() {
  const { locale } = useI18n();
  return (iso: string) =>
    new Date(iso).toLocaleString(locale === "ar" ? "ar-EG" : "en-EG", {
      timeZone: "Africa/Cairo",
      dateStyle: "medium",
      timeStyle: "short",
    });
}

function VisitSummary({ reservationId, visit }: { reservationId: string; visit: DisputedVisit }) {
  const { t, locale } = useI18n();
  const ar = locale === "ar";
  const time = useCairoTime();
  const terms = visit.snapshot;
  return (
    <div className="space-y-1 text-sm text-slate-600">
      {terms ? (
        <>
          <p className="font-bold text-slate-900">
            {ar ? terms.titleAr : terms.titleEn} ·{" "}
            <bdi>
              {formatMinorUnits(terms.customerPriceMinor, terms.currency, ar ? "ar" : "en")}
            </bdi>
          </p>
          <p>
            {ar ? terms.branchNameAr : terms.branchNameEn} ·{" "}
            <bdi dir="ltr">{terms.branchContactPhone}</bdi>
          </p>
        </>
      ) : null}
      <p>
        {t("ops.disputes.appointment")} {time(visit.scheduledStartAt)}
      </p>
      <p className="text-xs break-all">
        {t("ops.disputes.bookingNumber")} <bdi dir="ltr">{reservationId}</bdi>
      </p>
    </div>
  );
}

function Accounts({ accounts }: { accounts: ComplaintAccount[] }) {
  const { t } = useI18n();
  const time = useCairoTime();
  return (
    <ul className="grid gap-3 sm:grid-cols-2">
      {accounts.map((account) => (
        <li
          key={account.id}
          className="rounded-xl bg-slate-50 p-3 space-y-1 text-sm"
          data-testid="complaint-account"
        >
          <p className="font-bold text-slate-900">
            {account.raisedBy === "CUSTOMER"
              ? t("ops.disputes.fromCustomer")
              : t("ops.disputes.fromWorkshop")}{" "}
            · {t(`complaint.category.${account.category}`)}
          </p>
          {/* Written by either side in either language, so its direction follows its own text. */}
          <p dir="auto" className="whitespace-pre-wrap break-words text-slate-800">
            {account.description}
          </p>
          <p className="text-xs text-slate-500">{time(account.filedAt)}</p>
        </li>
      ))}
    </ul>
  );
}

function DecisionForm({
  busy,
  onDecide,
}: {
  busy: boolean;
  onDecide: (outcome: Outcome, note: string) => void;
}) {
  const { t } = useI18n();
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [note, setNote] = useState("");
  const ready = outcome !== null && note.trim().length >= DISPUTE_TEXT_MIN;
  return (
    <form
      className="space-y-3 border-t border-slate-200 pt-4"
      data-testid="decision-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) onDecide(outcome, note.trim());
      }}
    >
      <fieldset className="space-y-2" disabled={busy}>
        <legend className="text-sm font-bold text-slate-900">
          {t("ops.disputes.decisionTitle")}
        </legend>
        {OUTCOMES.map((value) => (
          <label
            key={value}
            className="flex items-start gap-3 rounded-xl border border-slate-200 p-3 text-sm"
          >
            <input
              type="radio"
              className="mt-1"
              checked={outcome === value}
              onChange={() => setOutcome(value)}
              data-testid={`decision-${value}`}
            />
            <span>
              <span className="block font-bold text-slate-900">
                {t(`ops.disputes.outcome.${value}`)}
              </span>
              <span className="block text-slate-600">{t(`ops.disputes.outcomeHelp.${value}`)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <label className="block space-y-1 text-sm">
        <span className="font-bold text-slate-900">{t("ops.disputes.noteLabel")}</span>
        <textarea
          dir="auto"
          rows={3}
          required
          disabled={busy}
          minLength={DISPUTE_TEXT_MIN}
          maxLength={DISPUTE_TEXT_MAX}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          className="w-full rounded-xl border border-slate-300 p-3"
          data-testid="decision-note"
        />
      </label>
      <p className="text-sm text-slate-600">{t("ops.disputes.decisionWarning")}</p>
      <button
        type="submit"
        disabled={busy || !ready}
        className={darkButton}
        data-testid="decision-submit"
      >
        {busy ? t("ops.disputes.saving") : t("ops.disputes.decideCta")}
      </button>
    </form>
  );
}
