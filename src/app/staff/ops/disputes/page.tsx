"use client";

import React from "react";
import { Scale } from "lucide-react";
import { useI18n } from "@/context/I18nContext";
import { DisputeConsole } from "@/components/ops/DisputeConsole";

export default function DisputesPage() {
  const { t, dir } = useI18n();

  return (
    <div className="space-y-6" dir={dir}>
      <div>
        <h1 className="text-2xl font-bold text-slate-900 tracking-tight flex items-center gap-2.5">
          <Scale className="w-7 h-7 text-brand-600" />
          <span>{t("ops.disputes.title")}</span>
        </h1>
        <p className="text-sm text-slate-600 mt-1">{t("ops.disputes.pageSubtitle")}</p>
      </div>

      <DisputeConsole />
    </div>
  );
}
