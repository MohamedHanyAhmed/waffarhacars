"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useI18n } from "@/context/I18nContext";
import {
  ComplaintFields,
  EMPTY_COMPLAINT,
  isComplaintReady,
  type ComplaintDraft,
} from "@/components/common/ComplaintFields";
import { formatMinorUnits, parseMajorToMinor } from "@/lib/money";
import { AlertCircle, CheckCircle2, KeyRound, Loader2, RefreshCw, Wrench } from "lucide-react";

type Entry = {
  reservationId: string;
  status: "CONFIRMED" | "CHECKED_IN" | "COMPLETED";
  version: number;
  branchId: string;
  scheduledStartAt: string;
  scheduledEndAt: string;
  serviceNameEn: string;
  serviceNameAr: string;
  currency: string;
  customerPriceMinor: string;
  awaitingCode: boolean;
  arrivalReportable: boolean;
};

type Branch = { id: string; branchCode: string; nameEn: string; nameAr: string };

type Worklist = {
  staff: { role: "BRANCH_ATTENDANT" | "BRANCH_MANAGER"; providerOrganizationId: string };
  branches: Branch[];
  entries: Entry[];
};

type Panel = {
  reservationId: string;
  kind: "fallback" | "complete" | "noshow" | "complaint";
} | null;

export function TerminalClient() {
  const { t, locale, dir } = useI18n();
  const isAr = locale === "ar";

  const [worklist, setWorklist] = useState<Worklist | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "signedOut" | "unavailable">(
    "loading"
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);

  const [scanPayload, setScanPayload] = useState("");
  const [fallbackCode, setFallbackCode] = useState("");
  const [completionCode, setCompletionCode] = useState("");
  const [amountPaid, setAmountPaid] = useState("");
  const [noteText, setNoteText] = useState("");
  const [complaint, setComplaint] = useState<ComplaintDraft>(EMPTY_COMPLAINT);

  /**
   * The API answers in English. A workshop in Cairo reads Arabic, so known outcomes are
   * translated here by their stable error code and the server's prose is used only for codes
   * this screen has not been taught — which is better than showing nothing.
   */
  const describe = useCallback(
    (code: string | undefined, fallbackMessage: string): string => {
      if (!code) return fallbackMessage;
      const key = `terminal.error.${code}`;
      const translated = t(key);
      return translated === key ? fallbackMessage : translated;
    },
    [t]
  );

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/provider/worklist", { cache: "no-store" });
      if (res.status === 401) {
        setLoadState("signedOut");
        return;
      }
      if (res.status === 503) {
        setLoadState("unavailable");
        return;
      }
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setLoadError(describe(body.error, body.message ?? t("terminal.loadFailed")));
        setLoadState("ready");
        return;
      }
      setWorklist((await res.json()) as Worklist);
      setLoadError(null);
      setLoadState("ready");
    } catch {
      setLoadError(t("terminal.loadFailed"));
      setLoadState("ready");
    }
  }, [describe, t]);

  useEffect(() => {
    // Declared inside the effect, as the staff pages do: the effect body must not call a
    // state-setting function synchronously, or React re-renders in a cascade.
    async function loadOnMount() {
      await load();
    }
    void loadOnMount();
  }, [load]);

  const closePanel = () => {
    setPanel(null);
    setFallbackCode("");
    setCompletionCode("");
    setAmountPaid("");
    setNoteText("");
    setComplaint(EMPTY_COMPLAINT);
  };

  const send = async (url: string, body: Record<string, unknown>, okText: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commandId: crypto.randomUUID(), ...body }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setNotice({ tone: "ok", text: okText });
        closePanel();
        setScanPayload("");
        await load();
      } else {
        // A rejection is a real answer about this car, not a glitch: it stays on screen until
        // the employee acts on it, and the list is reloaded because a version conflict means
        // the row they were looking at is already out of date.
        setNotice({
          tone: "bad",
          text: describe(data.error, data.message ?? t("terminal.actionFailed")),
        });
        if (data.error === "VERSION_CONFLICT") await load();
      }
    } catch {
      setNotice({ tone: "bad", text: t("terminal.actionFailed") });
    } finally {
      setBusy(false);
    }
  };

  const branchName = useCallback(
    (branchId: string) => {
      const branch = worklist?.branches.find((candidate) => candidate.id === branchId);
      if (!branch) return branchId.slice(0, 8);
      return isAr ? branch.nameAr : branch.nameEn;
    },
    [worklist, isAr]
  );

  const groups = useMemo(() => {
    const entries = worklist?.entries ?? [];
    return {
      expected: entries.filter((entry) => entry.status === "CONFIRMED"),
      present: entries.filter((entry) => entry.status === "CHECKED_IN"),
      done: entries.filter((entry) => entry.status === "COMPLETED"),
    };
  }, [worklist]);

  if (loadState === "loading") {
    return (
      <div className="flex items-center justify-center py-24" dir={dir}>
        <Loader2 className="w-8 h-8 animate-spin text-amber-500" aria-label={t("common.loading")} />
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
        <p className="text-sm text-slate-600">{t("terminal.signInPrompt")}</p>
        <Link
          href="/auth/login?returnUrl=%2Fprovider%2Fterminal"
          className="inline-block bg-slate-900 text-white rounded-xl px-5 py-3 text-sm font-bold"
        >
          {t("terminal.signInCta")}
        </Link>
      </div>
    );
  }

  if (loadState === "unavailable") {
    return (
      <div
        className="max-w-md mx-auto bg-white rounded-2xl border border-slate-200 p-8 text-center text-sm text-slate-600"
        dir={dir}
      >
        {t("terminal.unavailable")}
      </div>
    );
  }

  const row = (entry: Entry) => {
    const start = new Date(entry.scheduledStartAt);
    const openPanel = panel?.reservationId === entry.reservationId ? panel.kind : null;
    return (
      <li
        key={entry.reservationId}
        className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3"
        data-testid="terminal-row"
        data-reservation={entry.reservationId}
        data-status={entry.status}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-bold text-slate-900 truncate">
              {isAr ? entry.serviceNameAr : entry.serviceNameEn}
            </p>
            <p className="text-xs text-slate-500">
              {start.toLocaleTimeString(isAr ? "ar-EG" : "en-EG", {
                hour: "2-digit",
                minute: "2-digit",
              })}
              {" · "}
              {branchName(entry.branchId)}
            </p>
          </div>
          <div className="text-end shrink-0">
            <p className="font-black text-slate-900">
              {formatMinorUnits(entry.customerPriceMinor, entry.currency, isAr ? "ar" : "en")}
            </p>
            {entry.status === "CHECKED_IN" ? (
              <p
                className={`text-[11px] font-bold ${entry.awaitingCode ? "text-emerald-600" : "text-slate-400"}`}
              >
                {entry.awaitingCode ? t("terminal.awaitingCode") : t("terminal.noCodeYet")}
              </p>
            ) : null}
          </div>
        </div>

        {entry.status === "CONFIRMED" && openPanel === null ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <button
              type="button"
              onClick={() => setPanel({ reservationId: entry.reservationId, kind: "fallback" })}
              className="text-xs font-bold text-slate-700 underline"
            >
              {t("terminal.checkInWithCode")}
            </button>
            {/* The server decides this, with the same function the transaction uses: a
                customer who is not here ten minutes early is not late, and an
                always-available button would turn a report into a way of dropping a booking
                the workshop no longer wants. */}
            {entry.arrivalReportable ? (
              <button
                type="button"
                onClick={() => setPanel({ reservationId: entry.reservationId, kind: "noshow" })}
                className="text-xs font-bold text-amber-700 underline"
                data-testid="report-no-arrival"
              >
                {t("terminal.reportNoArrival")}
              </button>
            ) : null}
          </div>
        ) : null}

        {openPanel === "noshow" ? (
          <form
            className="space-y-2 rounded-xl bg-amber-50 border border-amber-200 p-3"
            onSubmit={(event) => {
              event.preventDefault();
              void send(
                "/api/v1/provider/arrival-failure",
                {
                  reservationId: entry.reservationId,
                  expectedVersion: entry.version,
                  ...(noteText.trim() ? { note: noteText.trim() } : {}),
                },
                t("terminal.reportedOk")
              );
            }}
          >
            {/* Said before the tap, not after: staff who believe this cancels the booking
                will press it expecting the slot back, and it does not do that. */}
            <p className="text-[11px] text-amber-900 font-bold">
              {t("terminal.reportNoArrivalExplainer")}
            </p>
            <label className="block text-xs font-bold text-slate-600" htmlFor="no-show-note">
              {t("terminal.noteLabel")}
            </label>
            <input
              id="no-show-note"
              value={noteText}
              onChange={(event) => setNoteText(event.target.value)}
              maxLength={500}
              className="w-full border border-slate-300 rounded-xl px-3 py-2 text-sm"
              autoComplete="off"
              data-testid="no-show-note"
            />
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={busy}
                className="flex-1 bg-amber-600 text-white rounded-xl py-2.5 text-sm font-bold disabled:opacity-50"
                data-testid="submit-no-arrival"
              >
                {busy ? (
                  <Loader2 className="w-4 h-4 animate-spin mx-auto" />
                ) : (
                  t("terminal.reportNoArrivalCta")
                )}
              </button>
              <button type="button" onClick={closePanel} className="px-4 text-sm text-slate-600">
                {t("terminal.cancel")}
              </button>
            </div>
          </form>
        ) : null}

        {entry.status === "CHECKED_IN" && openPanel === null ? (
          <button
            type="button"
            onClick={() => {
              setPanel({ reservationId: entry.reservationId, kind: "complete" });
              // The quoted price is what is normally handed over, so it is offered as the
              // starting figure and stays editable for the times it is not.
              setAmountPaid((Number(entry.customerPriceMinor) / 100).toFixed(2));
            }}
            className="w-full bg-emerald-600 text-white rounded-xl py-3 text-sm font-bold"
            data-testid="open-complete"
          >
            {t("terminal.completeCta")}
          </button>
        ) : null}
        {entry.status === "CHECKED_IN" && openPanel === null ? (
          <button
            type="button"
            onClick={() => setPanel({ reservationId: entry.reservationId, kind: "complaint" })}
            className="min-h-11 text-xs font-bold text-slate-700 underline"
            data-testid="complaint-start"
          >
            {t("complaint.startCta")}
          </button>
        ) : null}

        {openPanel === "complaint" ? (
          <form
            className="space-y-3 rounded-xl bg-slate-50 border border-slate-200 p-3"
            data-testid="complaint-form"
            onSubmit={(event) => {
              event.preventDefault();
              void send(
                "/api/v1/provider/complaints",
                {
                  reservationId: entry.reservationId,
                  category: complaint.category,
                  description: complaint.description.trim(),
                },
                t("complaint.filed")
              );
            }}
          >
            <ComplaintFields draft={complaint} onChange={setComplaint} disabled={busy} />
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={busy || !isComplaintReady(complaint)}
                className="flex-1 min-h-11 bg-slate-900 text-white rounded-xl text-sm font-bold disabled:opacity-50"
                data-testid="complaint-submit"
              >
                {busy ? (
                  <Loader2 className="w-4 h-4 animate-spin mx-auto" />
                ) : (
                  t("complaint.submit")
                )}
              </button>
              <button type="button" onClick={closePanel} className="px-4 text-sm text-slate-600">
                {t("terminal.cancel")}
              </button>
            </div>
          </form>
        ) : null}

        {openPanel === "fallback" ? (
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void send(
                "/api/v1/provider/check-in",
                {
                  reservationId: entry.reservationId,
                  expectedVersion: entry.version,
                  fallbackCode: fallbackCode.trim(),
                },
                t("terminal.checkedInOk")
              );
            }}
          >
            <label className="block text-xs font-bold text-slate-600" htmlFor="fallback-code">
              {t("terminal.fallbackLabel")}
            </label>
            <input
              id="fallback-code"
              value={fallbackCode}
              onChange={(event) => setFallbackCode(event.target.value)}
              className="w-full border border-slate-300 rounded-xl px-3 py-3 font-mono tracking-widest"
              autoComplete="off"
              required
            />
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={busy}
                className="flex-1 bg-slate-900 text-white rounded-xl py-3 text-sm font-bold disabled:opacity-50"
              >
                {busy ? (
                  <Loader2 className="w-4 h-4 animate-spin mx-auto" />
                ) : (
                  t("terminal.checkInCta")
                )}
              </button>
              <button type="button" onClick={closePanel} className="px-4 text-sm text-slate-600">
                {t("terminal.cancel")}
              </button>
            </div>
          </form>
        ) : null}

        {openPanel === "complete" ? (
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              // Parsed to piastres as an integer string: the amount never passes through a
              // float, because this figure is reconciled against real money. A figure that
              // does not parse is refused here rather than sent as a guess.
              const minor = parseMajorToMinor(amountPaid);
              if (minor === null) {
                setNotice({ tone: "bad", text: t("terminal.amountInvalid") });
                return;
              }
              void send(
                "/api/v1/provider/complete",
                {
                  reservationId: entry.reservationId,
                  expectedVersion: entry.version,
                  confirmationCode: completionCode.trim(),
                  amountPaidMinor: minor,
                },
                t("terminal.completedOk")
              );
            }}
          >
            <label className="block text-xs font-bold text-slate-600" htmlFor="completion-code">
              {t("terminal.codeLabel")}
            </label>
            <input
              id="completion-code"
              value={completionCode}
              onChange={(event) => setCompletionCode(event.target.value.replace(/\D/g, ""))}
              inputMode="numeric"
              maxLength={6}
              pattern="\d{6}"
              className="w-full border border-slate-300 rounded-xl px-3 py-3 text-2xl text-center font-mono tracking-[0.5em]"
              autoComplete="off"
              required
              data-testid="completion-code"
            />
            <label className="block text-xs font-bold text-slate-600" htmlFor="amount-paid">
              {t("terminal.amountLabel")}
            </label>
            <input
              id="amount-paid"
              value={amountPaid}
              onChange={(event) => setAmountPaid(event.target.value.replace(/[^\d.]/g, ""))}
              inputMode="decimal"
              className="w-full border border-slate-300 rounded-xl px-3 py-3 font-mono"
              required
            />
            <p className="text-[11px] text-slate-500">{t("terminal.amountHint")}</p>
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={busy}
                className="flex-1 bg-emerald-600 text-white rounded-xl py-3 text-sm font-bold disabled:opacity-50"
                data-testid="submit-complete"
              >
                {busy ? (
                  <Loader2 className="w-4 h-4 animate-spin mx-auto" />
                ) : (
                  t("terminal.completeConfirm")
                )}
              </button>
              <button type="button" onClick={closePanel} className="px-4 text-sm text-slate-600">
                {t("terminal.cancel")}
              </button>
            </div>
          </form>
        ) : null}
      </li>
    );
  };

  return (
    <div className="max-w-3xl mx-auto space-y-5 text-start" dir={dir}>
      <header className="bg-slate-900 text-white rounded-3xl p-5 border-b-4 border-amber-500">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-11 h-11 rounded-2xl bg-amber-500 flex items-center justify-center text-slate-950 shrink-0">
              <Wrench className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-black truncate">{t("terminal.title")}</h1>
              <p className="text-xs text-slate-300 truncate">
                {worklist?.branches.map((b) => (isAr ? b.nameAr : b.nameEn)).join(" · ") ||
                  t("terminal.noBranches")}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            className="shrink-0 text-xs font-bold text-slate-300 flex items-center gap-1"
            data-testid="terminal-refresh"
          >
            <RefreshCw className="w-4 h-4" />
            {t("terminal.refresh")}
          </button>
        </div>
      </header>

      {notice ? (
        <div
          role="status"
          data-testid="terminal-notice"
          className={`rounded-2xl p-4 text-sm font-bold flex items-start gap-2 ${
            notice.tone === "ok"
              ? "bg-emerald-50 text-emerald-800 border border-emerald-200"
              : "bg-rose-50 text-rose-800 border border-rose-200"
          }`}
        >
          {notice.tone === "ok" ? (
            <CheckCircle2 className="w-5 h-5 shrink-0" />
          ) : (
            <AlertCircle className="w-5 h-5 shrink-0" />
          )}
          <span>{notice.text}</span>
        </div>
      ) : null}

      {loadError ? (
        <div className="rounded-2xl p-4 bg-rose-50 text-rose-800 border border-rose-200 text-sm">
          {loadError}
        </div>
      ) : null}

      <form
        className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          // A scanned pass reveals the reservation only on the server, so the terminal cannot
          // read its version from the list. One is correct for every CONFIRMED booking in the
          // current lifecycle — nothing else advances a reservation before arrival — and if
          // that ever changes the server answers VERSION_CONFLICT, which is shown and
          // reloads the list rather than writing anything.
          void send(
            "/api/v1/provider/check-in",
            { passPayload: scanPayload.trim(), expectedVersion: 1 },
            t("terminal.checkedInOk")
          );
        }}
      >
        <label className="flex items-center gap-2 text-xs font-bold text-slate-600" htmlFor="scan">
          {t("terminal.scanLabel")}
        </label>
        <input
          id="scan"
          value={scanPayload}
          onChange={(event) => setScanPayload(event.target.value)}
          placeholder={t("terminal.scanPlaceholder")}
          className="w-full border border-slate-300 rounded-xl px-3 py-3 font-mono text-sm"
          autoComplete="off"
          data-testid="scan-input"
          required
        />
        <button
          type="submit"
          disabled={busy}
          className="w-full bg-amber-500 text-slate-950 rounded-xl py-3 text-sm font-black disabled:opacity-50"
          data-testid="scan-submit"
        >
          {busy ? <Loader2 className="w-4 h-4 animate-spin mx-auto" /> : t("terminal.scanCta")}
        </button>
        <p className="text-[11px] text-slate-500">{t("terminal.scanHint")}</p>
      </form>

      {groups.present.length > 0 ? (
        <section className="space-y-2">
          <h2 className="text-xs font-black uppercase tracking-widest text-slate-500">
            {t("terminal.presentHeading")}
          </h2>
          <ul className="space-y-2">{groups.present.map(row)}</ul>
        </section>
      ) : null}

      {groups.expected.length > 0 ? (
        <section className="space-y-2">
          <h2 className="text-xs font-black uppercase tracking-widest text-slate-500">
            {t("terminal.expectedHeading")}
          </h2>
          <ul className="space-y-2">{groups.expected.map(row)}</ul>
        </section>
      ) : null}

      {groups.done.length > 0 ? (
        <section className="space-y-2">
          <h2 className="text-xs font-black uppercase tracking-widest text-slate-500">
            {t("terminal.doneHeading")}
          </h2>
          <ul className="space-y-2 opacity-70">{groups.done.map(row)}</ul>
        </section>
      ) : null}

      {worklist && worklist.entries.length === 0 ? (
        <p className="text-center text-sm text-slate-500 py-8" data-testid="terminal-empty">
          {t("terminal.empty")}
        </p>
      ) : null}
    </div>
  );
}
