"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/context/I18nContext";
import { formatMinorUnits } from "@/lib/money";
import { Loader2, Receipt, RefreshCw, ShieldAlert } from "lucide-react";

type Statement = {
  settlementBatchId: string;
  periodLabel: string;
  currency: string;
  grossAmountMinor: string;
  adjustmentAmountMinor: string;
  netAmountMinor: string;
  paidAmountMinor: string;
  outstandingMinor: string;
  status: "ISSUED" | "PARTIALLY_PAID" | "SETTLED";
  lineItemCount: number;
  generatedAt: string;
};

type LineItem = {
  lineItemId: string;
  reservationId: string;
  currency: string;
  grossAmountMinor: string;
  adjustmentAmountMinor: string;
  netAmountMinor: string;
  accruedAt: string;
};

type Payment = {
  paymentId: string;
  amountMinor: string;
  currency: string;
  reference: string;
  receivedAt: string;
};

type StatementDetail = Statement & { lineItems: LineItem[]; payments: Payment[] };

/**
 * What this workshop has been charged, and what it has paid.
 *
 * Read-only by design. A workshop disputing a figure has the complaint route for that; letting
 * it edit a statement would make the ledger an argument rather than a record.
 */
export function ProviderStatements() {
  const { t, locale, dir } = useI18n();

  const [statements, setStatements] = useState<Statement[]>([]);
  const [totalOutstanding, setTotalOutstanding] = useState("0");
  const [pendingCredit, setPendingCredit] = useState("0");
  const [currency, setCurrency] = useState("EGP");
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [refreshTrigger, setRefreshTrigger] = useState(0);
  const [open, setOpen] = useState<StatementDetail | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);

  const money = useCallback(
    (minor: string, unit: string) => formatMinorUnits(minor, unit, locale),
    [locale]
  );

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;

    async function executeLoad() {
      try {
        const res = await fetch("/api/v1/provider/statements", {
          signal,
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (res.status === 401 || res.status === 403) {
          // Reception staff without a workshop membership land here. Told in place, because
          // there is no other page that would explain it any better.
          setForbidden(true);
          return;
        }
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.message || t("provider.statements.loadFailed"));
        }
        const body = await res.json();
        const rows: Statement[] = Array.isArray(body.statements) ? body.statements : [];
        setStatements(rows);
        setTotalOutstanding(body.totalOutstandingMinor ?? "0");
        setPendingCredit(body.pendingCreditMinor ?? "0");
        if (rows.length > 0) setCurrency(rows[0].currency);
        setLoadError(null);
      } catch (err: unknown) {
        if (signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : t("provider.statements.loadFailed"));
      } finally {
        if (!signal.aborted) setIsLoading(false);
      }
    }

    executeLoad();
    return () => controller.abort();
  }, [refreshTrigger, t]);

  const openStatement = useCallback(
    async (batchId: string) => {
      setOpenError(null);
      try {
        const res = await fetch(`/api/v1/provider/statements?batchId=${batchId}`, {
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (!res.ok) {
          setOpenError(t("provider.statements.loadFailed"));
          return;
        }
        setOpen(await res.json());
      } catch {
        setOpenError(t("provider.statements.loadFailed"));
      }
    },
    [t]
  );

  if (forbidden) {
    return (
      <div
        className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-start"
        data-testid="statements-forbidden"
        dir={dir}
      >
        <div className="flex items-start gap-3">
          <ShieldAlert className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
          <div>
            <h3 className="font-bold text-amber-900">{t("provider.statements.forbiddenTitle")}</h3>
            <p className="text-sm text-amber-800 mt-1">{t("provider.statements.forbiddenBody")}</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5 text-start" dir={dir} data-testid="provider-statements">
      <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-xs space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-bold text-slate-900 flex items-center gap-2">
            <Receipt className="w-5 h-5 text-brand-600" />
            <span>{t("provider.statements.listTitle")}</span>
          </h2>
          <button
            type="button"
            onClick={() => {
              setIsLoading(true);
              setRefreshTrigger((previous) => previous + 1);
            }}
            data-testid="statements-refresh"
            className="text-xs font-semibold text-slate-600 hover:text-slate-900 flex items-center gap-1.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>{t("provider.statements.refresh")}</span>
          </button>
        </div>

        {!isLoading && !loadError && (
          <div
            className="rounded-xl bg-slate-50 border border-slate-200 px-4 py-3"
            data-testid="statements-outstanding"
          >
            <p className="text-xs text-slate-600">{t("provider.statements.outstandingTotal")}</p>
            <p className="text-lg font-extrabold text-slate-900">
              {money(totalOutstanding, currency)}
            </p>
          </div>
        )}

        {/* Normally absent. Shown when a job was reversed after the statement that billed it had
            closed and the period since has not charged enough to absorb the credit: the money is
            owed and waiting, and saying so is the whole point. */}
        {!isLoading && !loadError && pendingCredit !== "0" && (
          <div
            className="rounded-xl bg-amber-50 border border-amber-200 px-4 py-3"
            data-testid="statements-pending-credit"
          >
            <p className="text-xs text-amber-900">{t("provider.statements.pendingCredit")}</p>
            <p className="text-lg font-extrabold text-amber-900">
              {money(pendingCredit, currency)}
            </p>
            <p className="text-[11px] text-amber-800 mt-1">
              {t("provider.statements.pendingCreditNote")}
            </p>
          </div>
        )}

        {isLoading && (
          <p
            className="text-sm text-slate-500 flex items-center gap-2"
            data-testid="statements-loading"
          >
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{t("provider.statements.loading")}</span>
          </p>
        )}

        {loadError && (
          <p className="text-sm text-rose-700" data-testid="statements-load-error">
            {loadError}
          </p>
        )}

        {!isLoading && !loadError && statements.length === 0 && (
          <p className="text-sm text-slate-500" data-testid="statements-empty">
            {t("provider.statements.empty")}
          </p>
        )}

        <ul className="space-y-2">
          {statements.map((statement) => (
            <li
              key={statement.settlementBatchId}
              data-testid="statement-row"
              className="rounded-xl border border-slate-200 p-4 flex flex-wrap items-center justify-between gap-3"
            >
              <div>
                <p className="font-bold text-sm text-slate-900">{statement.periodLabel}</p>
                <p className="text-xs text-slate-600 mt-0.5">
                  {t("provider.statements.charged")}{" "}
                  {money(statement.netAmountMinor, statement.currency)} ·{" "}
                  {t("provider.statements.paid")}{" "}
                  {money(statement.paidAmountMinor, statement.currency)} ·{" "}
                  {t("provider.statements.outstanding")}{" "}
                  <strong>{money(statement.outstandingMinor, statement.currency)}</strong>
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span
                  data-testid="statement-status"
                  className={`text-[11px] font-bold px-2.5 py-1 rounded-full border ${
                    statement.status === "SETTLED"
                      ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                      : statement.status === "PARTIALLY_PAID"
                        ? "bg-amber-50 text-amber-800 border-amber-200"
                        : "bg-slate-100 text-slate-700 border-slate-200"
                  }`}
                >
                  {t(`provider.statements.status.${statement.status}`)}
                </span>
                <button
                  type="button"
                  onClick={() => openStatement(statement.settlementBatchId)}
                  data-testid="statement-open"
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"
                >
                  {t("provider.statements.open")}
                </button>
              </div>
            </li>
          ))}
        </ul>

        {openError && (
          <p className="text-sm text-rose-700" data-testid="statement-open-error">
            {openError}
          </p>
        )}
      </div>

      {open && (
        <div
          className="bg-white rounded-2xl border border-brand-200 p-5 shadow-xs space-y-4"
          data-testid="statement-detail"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="font-bold text-slate-900">{open.periodLabel}</h3>
              <p className="text-xs text-slate-600 mt-1">
                {open.lineItemCount} {t("provider.statements.jobs")}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setOpen(null)}
              data-testid="statement-close"
              className="text-xs font-semibold text-slate-500 hover:text-slate-800 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"
            >
              {t("provider.statements.close")}
            </button>
          </div>

          <ul className="space-y-1">
            {open.lineItems.map((line) => (
              <li
                key={line.lineItemId}
                data-testid="statement-line"
                className="text-xs text-slate-700 flex flex-wrap justify-between gap-2 border-b border-slate-100 pb-1"
              >
                <span>{new Date(line.accruedAt).toISOString().slice(0, 10)}</span>
                <span>
                  {money(line.grossAmountMinor, line.currency)}
                  {line.adjustmentAmountMinor !== "0" && (
                    <>
                      {" − "}
                      <span className="text-emerald-700" data-testid="statement-line-credit">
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

          {open.payments.length > 0 && (
            <div>
              <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wide">
                {t("provider.statements.paymentsTitle")}
              </h4>
              <ul className="mt-2 space-y-1">
                {open.payments.map((payment) => (
                  <li
                    key={payment.paymentId}
                    data-testid="statement-payment"
                    className="text-xs text-slate-700 flex justify-between gap-2"
                  >
                    <span className="font-mono">{payment.reference}</span>
                    <strong>{money(payment.amountMinor, payment.currency)}</strong>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
