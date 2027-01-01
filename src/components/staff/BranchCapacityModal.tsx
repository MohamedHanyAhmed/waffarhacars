"use client";

import React, { useState } from "react";
import { Loader2 } from "lucide-react";
import { useI18n } from "@/context/I18nContext";
import { BranchCapacityField } from "@/components/staff/BranchCapacityField";
import { isValidBranchCapacity } from "@/lib/provider/branch-capacity";

export interface BranchCapacityModalProps {
  branchName: string;
  currentCapacity: number | undefined;
  onClose: () => void;
  /** Resolves once saved; rejects with a message to show. */
  onConfirm: (concurrentCapacity: number) => Promise<void>;
}

/** Lets Operations change how many cars a live branch takes at once. */
export function BranchCapacityModal({
  branchName,
  currentCapacity,
  onClose,
  onConfirm,
}: BranchCapacityModalProps) {
  const { t, dir } = useI18n();
  const [capacity, setCapacity] = useState<number | "">(currentCapacity ?? "");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValidBranchCapacity(capacity)) {
      setErrorMessage(t("onboarding.branch.capacityInvalid"));
      return;
    }
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      await onConfirm(capacity);
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : t("onboarding.branch.capacityFailed"));
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs"
      dir={dir}
      role="dialog"
      aria-modal="true"
      aria-labelledby="branch-capacity-title"
    >
      <form
        onSubmit={handleSubmit}
        noValidate
        className="bg-white rounded-2xl shadow-xl border border-slate-200 w-full max-w-md p-5 space-y-4"
      >
        <div>
          <h3 id="branch-capacity-title" className="text-base font-bold text-slate-900">
            {t("onboarding.branch.capacityTitle")}
          </h3>
          <p className="text-xs text-slate-500 font-medium truncate">{branchName}</p>
        </div>
        <p className="text-xs text-slate-600 leading-relaxed">
          {t("onboarding.branch.capacityChangeNote")}
        </p>
        {errorMessage && (
          <div
            role="alert"
            className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-800 text-xs font-medium"
          >
            {errorMessage}
          </div>
        )}
        <BranchCapacityField value={capacity} onChange={setCapacity} disabled={isSubmitting} />
        <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100">
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="px-4 py-2 rounded-lg border border-slate-200 text-slate-700 text-xs font-semibold hover:bg-slate-50 disabled:opacity-50"
          >
            {t("onboarding.modals.cancel")}
          </button>
          <button
            type="submit"
            disabled={isSubmitting}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-brand-600 text-white text-xs font-semibold hover:bg-brand-700 disabled:opacity-50"
          >
            {isSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{t("onboarding.branch.capacitySave")}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
