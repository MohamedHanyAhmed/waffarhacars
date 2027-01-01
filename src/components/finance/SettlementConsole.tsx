"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useI18n } from "@/context/I18nContext";
import { formatMinorUnits, parseMajorToMinor } from "@/lib/money";
import {
  CheckCircle2,
  FileSpreadsheet,
  Loader2,
  RefreshCw,
  Receipt,
  ShieldAlert,
} from "lucide-react";

type BatchSummary = {
  settlementBatchId: string;
  periodLabel: string;
  currency: string;
  grossAmountMinor: string;
  adjustmentAmountMinor: string;
  carriedCreditMinor?: string;
  netAmountMinor: string;
  paidAmountMinor: string;
  outstandingMinor: string;
  status: "ISSUED" | "PARTIALLY_PAID" | "SETTLED";
  lineItemCount: number;
  generatedAt: string;
  settledAt: string | null;
  version: number;
  provider?: { id: string; nameEn: string; nameAr: string };
};

type LineItem = {
  lineItemId: string;
  reservationId: string;
  currency: string;
  grossAmountMinor: string;
  adjustmentAmountMinor: string;
  carriedCreditMinor?: string;
  netAmountMinor: string;
  rateBps: number;
  accruedAt: string;
};

type Payment = {
  paymentId: string;
  amountMinor: string;
  currency: string;
  reference: string;
  receivedAt: string;
};

type BatchDetail = BatchSummary & { lineItems: LineItem[]; payments: Payment[] };
type ProviderOption = { id: string; nameEn: string; nameAr: string };

/**
 * The finance console for monthly statements.
 *
 * This screen exists because PR 6B shipped the whole billing transaction with no surface: the
 * only person who could invoice a workshop, or see what it owed, was someone able to issue an
 * HTTP request by hand. The same omission in PR 5E is what PR 5F had to come back and fix.
 */
export function SettlementConsole() {
  const { t, locale, dir } = useI18n();

  const router = useRouter();

  const [batches, setBatches] = useState<BatchSummary[]>([]);
  const [providers, setProviders] = useState<ProviderOption[]>([]);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [refreshTrigger, setRefreshTrigger] = useState(0);

  // Generation
  const [providerId, setProviderId] = useState("");
  const [period, setPeriod] = useState("");
  const [isGenerating, setIsGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // One statement, opened
  const [openBatch, setOpenBatch] = useState<BatchDetail | null>(null);
  const [isOpening, setIsOpening] = useState(false);
  const [paymentAmount, setPaymentAmount] = useState("");
  const [paymentReference, setPaymentReference] = useState("");
  const [isPaying, setIsPaying] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);

  const money = useCallback(
    (minor: string, currency: string) => formatMinorUnits(minor, currency, locale),
    [locale]
  );

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;

    async function executeLoad() {
      try {
        const res = await fetch("/api/v1/staff/settlements", {
          signal,
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (res.status === 401) {
          router.replace("/staff/login");
          return;
        }
        if (res.status === 403) {
          // A signed-in colleague without ledger:read is told so here. Bouncing them to a login
          // page they are already past would say nothing true about why they cannot see this.
          setForbidden(true);
          return;
        }
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.message || t("finance.settlement.loadFailed"));
        }
        const body = await res.json();
        setBatches(Array.isArray(body.batches) ? body.batches : []);
        setLoadError(null);
      } catch (err: unknown) {
        if (signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : t("finance.settlement.loadFailed"));
      } finally {
        if (!signal.aborted) setIsLoading(false);
      }
    }

    executeLoad();
    return () => controller.abort();
  }, [router, refreshTrigger, t]);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;

    // Kept apart from the statement list on purpose: a provider directory that fails must not
    // blank the statements, which is the part finance came here to read.
    async function executeProviderLoad() {
      try {
        const res = await fetch("/api/v1/staff/providers", {
          signal,
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (!res.ok) throw new Error(t("finance.settlement.providersFailed"));
        const body = await res.json();
        const rows: ProviderOption[] = Array.isArray(body.data) ? body.data : [];
        setProviders(rows);
        setProviderError(null);
      } catch {
        if (signal.aborted) return;
        setProviderError(t("finance.settlement.providersFailed"));
      }
    }

    executeProviderLoad();
    return () => controller.abort();
  }, [t]);

  const refresh = useCallback(() => {
    setIsLoading(true);
    setLoadError(null);
    setRefreshTrigger((previous) => previous + 1);
  }, []);

  /**
   * Loads one statement.
   *
   * `keepEntry` matters: after a refused payment the figures on screen are stale and must be
   * reloaded, but the refusal and what was typed have to survive that reload. Clearing them --
   * as this did at first -- wiped the only explanation of what went wrong, and made finance
   * retype an amount they were about to correct.
   */
  const openStatement = useCallback(
    async (batchId: string, keepEntry = false) => {
      setIsOpening(true);
      if (!keepEntry) {
        setPaymentError(null);
        setPaymentAmount("");
        setPaymentReference("");
      }
      try {
        const res = await fetch(`/api/v1/staff/settlements/${batchId}`, {
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (!res.ok) {
          setLoadError(t("finance.settlement.loadFailed"));
          return;
        }
        setOpenBatch(await res.json());
      } catch {
        setLoadError(t("finance.settlement.loadFailed"));
      } finally {
        setIsOpening(false);
      }
    },
    [t]
  );

  const generate = useCallback(async () => {
    const match = /^(\d{4})-(\d{2})$/.exec(period);
    if (!providerId || !match) {
      setGenerateError(t("finance.settlement.generateIncomplete"));
      return;
    }
    setIsGenerating(true);
    setGenerateError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/v1/staff/settlements", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          providerOrganizationId: providerId,
          periodYear: Number(match[1]),
          periodMonth: Number(match[2]),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setGenerateError(body.message || t("finance.settlement.generateFailed"));
        return;
      }
      setNotice(
        body.unbilledBeforePeriod > 0
          ? `${t("finance.settlement.generatedNotice")} ${t("finance.settlement.backlogWarning").replace("{count}", String(body.unbilledBeforePeriod))}`
          : t("finance.settlement.generatedNotice")
      );
      setRefreshTrigger((previous) => previous + 1);
    } catch {
      setGenerateError(t("finance.settlement.generateFailed"));
    } finally {
      setIsGenerating(false);
    }
  }, [period, providerId, t]);

  const recordPayment = useCallback(async () => {
    if (!openBatch) return;
    const minor = parseMajorToMinor(paymentAmount);
    if (!minor || minor === "0") {
      // Refused here rather than sent: this figure is reconciled against money that arrived in
      // a bank account, so a mistyped amount must not travel.
      setPaymentError(t("finance.settlement.amountInvalid"));
      return;
    }
    if (!paymentReference.trim()) {
      setPaymentError(t("finance.settlement.referenceRequired"));
      return;
    }
    setIsPaying(true);
    setPaymentError(null);
    try {
      const res = await fetch(`/api/v1/staff/settlements/${openBatch.settlementBatchId}/payments`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          amountMinor: minor,
          reference: paymentReference.trim(),
          receivedAt: new Date().toISOString(),
          expectedVersion: openBatch.version,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPaymentError(body.message || t("finance.settlement.paymentFailed"));
        // The balance or version has moved under us whatever the refusal was, so what is on
        // screen is stale: reopen the statement rather than leave a wrong figure showing. The
        // refusal itself is kept, or reloading would erase the reason it failed.
        await openStatement(openBatch.settlementBatchId, true);
        setRefreshTrigger((previous) => previous + 1);
        return;
      }
      setNotice(
        body.status === "SETTLED"
          ? t("finance.settlement.settledNotice")
          : t("finance.settlement.paymentNotice")
      );
      await openStatement(openBatch.settlementBatchId);
      setRefreshTrigger((previous) => previous + 1);
    } catch {
      setPaymentError(t("finance.settlement.paymentFailed"));
    } finally {
      setIsPaying(false);
    }
  }, [openBatch, paymentAmount, paymentReference, openStatement, t]);

  const providerName = useCallback(
    (provider?: { nameEn: string; nameAr: string }) =>
      provider ? (locale === "ar" ? provider.nameAr : provider.nameEn) : "—",
    [locale]
  );

  const totalOutstanding = useMemo(
    () => batches.reduce((sum, batch) => sum + BigInt(batch.outstandingMinor), 0n).toString(),
    [batches]
  );

  if (forbidden) {
    return (
      <div
        className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-start"
        data-testid="settlement-forbidden"
        dir={dir}
      >
        <div className="flex items-start gap-3">
          <ShieldAlert className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
          <div>
            <h3 className="font-bold text-amber-900">{t("finance.settlement.forbiddenTitle")}</h3>
            <p className="text-sm text-amber-800 mt-1">{t("finance.settlement.forbiddenBody")}</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 text-start" dir={dir} data-testid="settlement-console">
      {/* Issue a month */}
      <section className="bg-white rounded-2xl border border-slate-200 p-5 shadow-xs space-y-4">
        <h2 className="font-bold text-slate-900 flex items-center gap-2">
          <FileSpreadsheet className="w-5 h-5 text-brand-600" />
          <span>{t("finance.settlement.generateTitle")}</span>
        </h2>
        <p className="text-xs text-slate-500">{t("finance.settlement.generateHelp")}</p>

        {providerError && (
          <p className="text-xs text-rose-700" data-testid="provider-load-error">
            {providerError}
          </p>
        )}

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="text-xs font-semibold text-slate-700 space-y-1">
            <span>{t("finance.settlement.providerLabel")}</span>
            <select
              value={providerId}
              onChange={(event) => setProviderId(event.target.value)}
              data-testid="generate-provider"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal"
            >
              <option value="">{t("finance.settlement.providerPlaceholder")}</option>
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {providerName(provider)}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs font-semibold text-slate-700 space-y-1">
            <span>{t("finance.settlement.periodLabel")}</span>
            <input
              type="month"
              value={period}
              onChange={(event) => setPeriod(event.target.value)}
              data-testid="generate-period"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal"
            />
          </label>

          <div className="flex items-end">
            <button
              type="button"
              onClick={generate}
              disabled={isGenerating}
              data-testid="generate-submit"
              className="w-full rounded-lg bg-brand-600 px-4 py-2 text-sm font-bold text-white hover:bg-brand-700 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"
            >
              {isGenerating ? (
                <Loader2 className="w-4 h-4 animate-spin mx-auto" />
              ) : (
                t("finance.settlement.generateButton")
              )}
            </button>
          </div>
        </div>

        {generateError && (
          <p className="text-sm text-rose-700" data-testid="generate-error">
            {generateError}
          </p>
        )}
      </section>

      {notice && (
        <div
          className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 flex items-start gap-2"
          data-testid="settlement-notice"
        >
          <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {/* The statements */}
      <section className="bg-white rounded-2xl border border-slate-200 p-5 shadow-xs space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-bold text-slate-900 flex items-center gap-2">
            <Receipt className="w-5 h-5 text-brand-600" />
            <span>{t("finance.settlement.listTitle")}</span>
          </h2>
          <button
            type="button"
            onClick={refresh}
            data-testid="settlement-refresh"
            className="text-xs font-semibold text-slate-600 hover:text-slate-900 flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400 rounded"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>{t("finance.settlement.refresh")}</span>
          </button>
        </div>

        {batches.length > 0 && (
          <p className="text-xs text-slate-600" data-testid="settlement-outstanding-total">
            {t("finance.settlement.outstandingTotal")}{" "}
            <strong>{money(totalOutstanding, batches[0].currency)}</strong>
          </p>
        )}

        {isLoading && (
          <p
            className="text-sm text-slate-500 flex items-center gap-2"
            data-testid="settlement-loading"
          >
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{t("finance.settlement.loading")}</span>
          </p>
        )}

        {loadError && (
          <p className="text-sm text-rose-700" data-testid="settlement-load-error">
            {loadError}
          </p>
        )}

        {!isLoading && !loadError && batches.length === 0 && (
          <p className="text-sm text-slate-500" data-testid="settlement-empty">
            {t("finance.settlement.empty")}
          </p>
        )}

        <ul className="space-y-2">
          {batches.map((batch) => (
            <li
              key={batch.settlementBatchId}
              data-testid="settlement-row"
              className="rounded-xl border border-slate-200 p-4 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <p className="font-bold text-sm text-slate-900">
                  {providerName(batch.provider)}{" "}
                  <span className="font-normal text-slate-500">· {batch.periodLabel}</span>
                </p>
                <p className="text-xs text-slate-600 mt-0.5">
                  {t("finance.settlement.net")} {money(batch.netAmountMinor, batch.currency)} ·{" "}
                  {t("finance.settlement.paid")} {money(batch.paidAmountMinor, batch.currency)} ·{" "}
                  {t("finance.settlement.outstanding")}{" "}
                  <strong>{money(batch.outstandingMinor, batch.currency)}</strong>
                </p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  {batch.lineItemCount} {t("finance.settlement.jobs")}
                </p>
              </div>

              <div className="flex items-center gap-2">
                <span
                  data-testid="settlement-status"
                  className={`text-[11px] font-bold px-2.5 py-1 rounded-full border ${
                    batch.status === "SETTLED"
                      ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                      : batch.status === "PARTIALLY_PAID"
                        ? "bg-amber-50 text-amber-800 border-amber-200"
                        : "bg-slate-100 text-slate-700 border-slate-200"
                  }`}
                >
                  {t(`finance.settlement.status.${batch.status}`)}
                </span>
                <button
                  type="button"
                  onClick={() => openStatement(batch.settlementBatchId)}
                  data-testid="settlement-open"
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"
                >
                  {t("finance.settlement.open")}
                </button>
              </div>
            </li>
          ))}
        </ul>
      </section>

      {/* One statement, with its jobs and what has been paid */}
      {openBatch && (
        <section
          className="bg-white rounded-2xl border border-brand-200 p-5 shadow-xs space-y-4"
          data-testid="settlement-detail"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="font-bold text-slate-900">
                {providerName(openBatch.provider)} · {openBatch.periodLabel}
              </h2>
              <p className="text-xs text-slate-600 mt-1">
                {t("finance.settlement.gross")}{" "}
                {money(openBatch.grossAmountMinor, openBatch.currency)} ·{" "}
                {t("finance.settlement.credited")}{" "}
                {money(openBatch.adjustmentAmountMinor, openBatch.currency)} ·{" "}
                {t("finance.settlement.net")} {money(openBatch.netAmountMinor, openBatch.currency)}
              </p>
              {/* Shown only when some of the credit belongs to a job billed on an earlier,
                  closed statement, so the figure is not mistaken for a reversal of this
                  period's own work. */}
              {openBatch.carriedCreditMinor && openBatch.carriedCreditMinor !== "0" && (
                <p className="text-xs text-amber-800 mt-1" data-testid="settlement-carried-credit">
                  {t("finance.settlement.carriedCredit")}{" "}
                  {money(openBatch.carriedCreditMinor, openBatch.currency)}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => setOpenBatch(null)}
              data-testid="settlement-close"
              className="text-xs font-semibold text-slate-500 hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400 rounded"
            >
              {t("finance.settlement.close")}
            </button>
          </div>

          <div>
            <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wide">
              {t("finance.settlement.jobsTitle")}
            </h3>
            <ul className="mt-2 space-y-1">
              {openBatch.lineItems.map((line) => (
                <li
                  key={line.lineItemId}
                  data-testid="settlement-line"
                  className="text-xs text-slate-700 flex flex-wrap justify-between gap-2 border-b border-slate-100 pb-1"
                >
                  <span className="font-mono">{line.reservationId.slice(0, 8)}</span>
                  <span>
                    {money(line.grossAmountMinor, line.currency)}
                    {line.adjustmentAmountMinor !== "0" && (
                      <>
                        {" − "}
                        <span className="text-rose-700" data-testid="settlement-line-credit">
                          {money(line.adjustmentAmountMinor, line.currency)}
                        </span>
                      </>
                    )}
                    {" = "}
                    <strong>{money(line.netAmountMinor, line.currency)}</strong>
                  </span>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wide">
              {t("finance.settlement.paymentsTitle")}
            </h3>
            {openBatch.payments.length === 0 ? (
              <p className="text-xs text-slate-500 mt-1" data-testid="settlement-no-payments">
                {t("finance.settlement.noPayments")}
              </p>
            ) : (
              <ul className="mt-2 space-y-1">
                {openBatch.payments.map((payment) => (
                  <li
                    key={payment.paymentId}
                    data-testid="settlement-payment"
                    className="text-xs text-slate-700 flex flex-wrap justify-between gap-2"
                  >
                    <span className="font-mono">{payment.reference}</span>
                    <span>
                      <strong>{money(payment.amountMinor, payment.currency)}</strong>{" "}
                      <span className="text-slate-500">
                        {new Date(payment.receivedAt).toISOString().slice(0, 10)}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {openBatch.status === "SETTLED" ? (
            <p
              className="text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3"
              data-testid="settlement-settled"
            >
              {t("finance.settlement.alreadySettled")}
            </p>
          ) : (
            <div className="border-t border-slate-200 pt-4 space-y-3">
              <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wide">
                {t("finance.settlement.recordTitle")}
              </h3>
              <p className="text-xs text-slate-500">
                {t("finance.settlement.recordHelp")}{" "}
                <strong>{money(openBatch.outstandingMinor, openBatch.currency)}</strong>
              </p>
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="text-xs font-semibold text-slate-700 space-y-1">
                  <span>{t("finance.settlement.amountLabel")}</span>
                  <input
                    inputMode="decimal"
                    value={paymentAmount}
                    onChange={(event) => setPaymentAmount(event.target.value)}
                    data-testid="payment-amount"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal"
                  />
                </label>
                <label className="text-xs font-semibold text-slate-700 space-y-1">
                  <span>{t("finance.settlement.referenceLabel")}</span>
                  <input
                    value={paymentReference}
                    onChange={(event) => setPaymentReference(event.target.value)}
                    data-testid="payment-reference"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal"
                  />
                </label>
                <div className="flex items-end">
                  <button
                    type="button"
                    onClick={recordPayment}
                    disabled={isPaying || isOpening}
                    data-testid="payment-submit"
                    className="w-full rounded-lg bg-slate-900 px-4 py-2 text-sm font-bold text-white hover:bg-slate-800 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"
                  >
                    {isPaying ? (
                      <Loader2 className="w-4 h-4 animate-spin mx-auto" />
                    ) : (
                      t("finance.settlement.recordButton")
                    )}
                  </button>
                </div>
              </div>
              {paymentError && (
                <p className="text-sm text-rose-700" data-testid="payment-error">
                  {paymentError}
                </p>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
