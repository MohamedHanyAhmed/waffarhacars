"use client";

import React from "react";
import { AlertTriangle } from "lucide-react";
import { useI18n } from "@/context/I18nContext";
import { ArrivalFailureQueue } from "@/components/ops/ArrivalFailureQueue";

export default function NoShowQueuePage() {
  const { t, dir } = useI18n();

  return (
    <div className="space-y-6" dir={dir}>
      <div>
        <h1 className="text-2xl font-bold text-slate-900 tracking-tight flex items-center gap-2.5">
          <AlertTriangle className="w-7 h-7 text-brand-600" />
          <span>{t("ops.noShow.title")}</span>
        </h1>
        <p className="text-xs text-slate-500 mt-1">{t("ops.noShow.pageSubtitle")}</p>
      </div>

      <ArrivalFailureQueue />
    </div>
  );
}
