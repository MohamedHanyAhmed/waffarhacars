"use client";

import React, { useState } from "react";
import { useI18n } from "@/context/I18nContext";
import {
  ComplaintFields,
  EMPTY_COMPLAINT,
  isComplaintReady,
  type ComplaintDraft,
} from "@/components/common/ComplaintFields";
import { useCommandId } from "@/components/customer/account/AccountContent";
import { AccountRequestError, fileComplaint, isUncertain } from "@/lib/customer/account-client";

/** Lets a customer report a problem while the car is still at the workshop. */
export function ComplaintCard({
  reservationId,
  alreadyFiled,
  onFiled,
}: {
  reservationId: string;
  alreadyFiled: boolean;
  onFiled: () => Promise<void>;
}) {
  const { t } = useI18n();
  const command = useCommandId();
  const [draft, setDraft] = useState<ComplaintDraft | null>(null);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<"uncertain" | "tooLate" | "failed" | null>(null);

  if (alreadyFiled)
    return (
      <p className="text-sm text-slate-700" data-testid="complaint-filed">
        {t("complaint.filed")}
      </p>
    );

  if (!draft)
    return (
      <button
        type="button"
        onClick={() => setDraft(EMPTY_COMPLAINT)}
        className="min-h-11 text-sm font-semibold text-slate-600 underline"
        data-testid="complaint-start"
      >
        {t("complaint.startCta")}
      </button>
    );

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (sending || draft.category === "" || !isComplaintReady(draft)) return;
    setSending(true);
    setProblem(null);
    const description = draft.description.trim();
    const commandId = command.take(`${draft.category}:${description}`);
    try {
      await fileComplaint(reservationId, { commandId, category: draft.category, description });
      command.settle();
      await onFiled();
    } catch (error) {
      if (isUncertain(error)) {
        setProblem("uncertain");
      } else {
        command.settle();
        const { code } = error as AccountRequestError;
        // Already on file, perhaps from another phone: the reloaded booking says so.
        if (code === "ALREADY_COMPLAINED") await onFiled();
        else setProblem(code === "RESERVATION_NOT_COMPLAINABLE" ? "tooLate" : "failed");
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <form
      className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-3"
      onSubmit={submit}
      data-testid="complaint-form"
    >
      <ComplaintFields draft={draft} onChange={setDraft} disabled={sending} />
      {problem ? (
        <p role="alert" className="text-sm font-bold text-rose-800" data-testid="complaint-problem">
          {t(`complaint.${problem}`)}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={sending || !isComplaintReady(draft)}
          className="min-h-11 rounded-xl bg-slate-900 px-4 text-sm font-bold text-white disabled:opacity-50"
          data-testid="complaint-submit"
        >
          {t("complaint.submit")}
        </button>
        <button
          type="button"
          disabled={sending}
          onClick={() => setDraft(null)}
          className="min-h-11 px-4 text-sm font-semibold text-slate-600"
        >
          {t("common.cancel")}
        </button>
      </div>
    </form>
  );
}
