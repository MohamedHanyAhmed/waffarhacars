"use client";

import React from "react";
import { useI18n } from "@/context/I18nContext";
import {
  COMPLAINT_CATEGORIES,
  DISPUTE_TEXT_MAX,
  DISPUTE_TEXT_MIN,
  type ComplaintCategory,
} from "@/lib/dispute/queue-contract";

export type ComplaintDraft = { category: ComplaintCategory | ""; description: string };
export const EMPTY_COMPLAINT: ComplaintDraft = { category: "", description: "" };

export function isComplaintReady(draft: ComplaintDraft): boolean {
  return draft.category !== "" && draft.description.trim().length >= DISPUTE_TEXT_MIN;
}

/** The questions both sides answer, so operations compares like with like. */
export function ComplaintFields({
  draft,
  onChange,
  disabled,
}: {
  draft: ComplaintDraft;
  onChange: (draft: ComplaintDraft) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-700">{t("complaint.explainer")}</p>
      <label className="block space-y-1">
        <span className="font-bold text-slate-700">{t("complaint.categoryLabel")}</span>
        <select
          required
          disabled={disabled}
          value={draft.category}
          onChange={(event) =>
            onChange({ ...draft, category: event.target.value as ComplaintDraft["category"] })
          }
          className="min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3"
          data-testid="complaint-category"
        >
          <option value="">{t("complaint.choose")}</option>
          {COMPLAINT_CATEGORIES.map((category) => (
            <option key={category} value={category}>
              {t(`complaint.category.${category}`)}
            </option>
          ))}
        </select>
      </label>
      <label className="block space-y-1">
        <span className="font-bold text-slate-700">{t("complaint.descriptionLabel")}</span>
        <textarea
          dir="auto"
          rows={4}
          required
          disabled={disabled}
          minLength={DISPUTE_TEXT_MIN}
          maxLength={DISPUTE_TEXT_MAX}
          value={draft.description}
          onChange={(event) => onChange({ ...draft, description: event.target.value })}
          className="w-full rounded-xl border border-slate-300 bg-white p-3"
          data-testid="complaint-description"
        />
      </label>
      <p className="text-slate-600">{t("complaint.onceNote")}</p>
    </div>
  );
}
