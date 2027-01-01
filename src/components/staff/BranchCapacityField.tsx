"use client";

import React from "react";
import { useI18n } from "@/context/I18nContext";
import { BRANCH_CAPACITY_MAX, BRANCH_CAPACITY_MIN } from "@/lib/provider/branch-capacity";

export interface BranchCapacityFieldProps {
  value: number | "";
  onChange: (value: number | "") => void;
  disabled?: boolean;
  error?: string;
}

/** How many cars a branch takes at once. Shared by the branch forms and the Operations dialog. */
export function BranchCapacityField({
  value,
  onChange,
  disabled,
  error,
}: BranchCapacityFieldProps) {
  const { t } = useI18n();

  return (
    <div>
      <label htmlFor="branchCapacity" className="block text-xs font-semibold text-slate-700 mb-1">
        {t("onboarding.branch.capacityLabel")} <span className="text-rose-600">*</span>
      </label>
      <input
        id="branchCapacity"
        type="number"
        inputMode="numeric"
        min={BRANCH_CAPACITY_MIN}
        max={BRANCH_CAPACITY_MAX}
        step={1}
        required
        disabled={disabled}
        value={value}
        dir="ltr"
        aria-describedby="branchCapacityHelp"
        aria-invalid={error ? true : undefined}
        onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))}
        className={`w-full px-3 py-2 text-xs border rounded-xl focus:ring-2 focus:ring-brand-500 font-mono disabled:bg-slate-50 disabled:cursor-not-allowed ${
          error ? "border-rose-400 bg-rose-50/50" : "border-slate-200"
        }`}
      />
      <p id="branchCapacityHelp" className="text-[11px] text-slate-500 mt-1">
        {t("onboarding.branch.capacityHelp")}
      </p>
      {error && <p className="text-[11px] text-rose-600 font-medium mt-1">{error}</p>}
    </div>
  );
}
