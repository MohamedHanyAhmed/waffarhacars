"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useI18n } from "@/context/I18nContext";
import {
  ShieldCheck,
  User,
  Building2,
  BadgeCheck,
  LogOut,
  Loader2,
  Lock,
  AlertTriangle,
} from "lucide-react";
import {
  isCompleteActiveStaffStatus,
  type ActiveStaffStatus,
  type StaffAuthStatusResponse,
} from "@/lib/staff/status-contract";

export function StaffDashboard() {
  const { t, dir } = useI18n();
  const router = useRouter();

  const [data, setData] = useState<ActiveStaffStatus | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    async function loadStatus() {
      try {
        const res = await fetch("/api/v1/staff/auth/status", {
          signal: controller.signal,
          headers: {
            Accept: "application/json",
          },
        });

        if (controller.signal.aborted) return;

        if (res.status === 401) {
          router.replace("/staff/login");
          return;
        }

        if (res.status === 403) {
          setError(t("staff.unauthorized") || "Not authorized for staff portal");
          setIsLoading(false);
          return;
        }

        if (res.status === 503) {
          setError("Authentication service temporarily unavailable");
          setIsLoading(false);
          return;
        }

        if (!res.ok) {
          setError("Failed to load staff session status");
          setIsLoading(false);
          return;
        }

        const json = (await res.json()) as StaffAuthStatusResponse;
        if (controller.signal.aborted) return;

        if (json.state === "PASSWORD_CHANGE_REQUIRED") {
          router.replace("/staff/activate-password");
          return;
        }
        if (json.state === "MFA_ENROLLMENT_REQUIRED" || json.state === "MFA_ENROLLMENT_PENDING") {
          router.replace("/staff/mfa/enroll");
          return;
        }
        if (json.state === "MFA_VERIFICATION_REQUIRED") {
          router.replace("/staff/login");
          return;
        }
        if (json.state === "SUSPENDED") {
          setError(t("staff.suspended") || "Account suspended");
          setIsLoading(false);
          return;
        }

        if (json.state !== "ACTIVE" || !isCompleteActiveStaffStatus(json)) {
          setError("Incomplete or malformed staff identity record");
          setIsLoading(false);
          return;
        }

        setData(json);
      } catch {
        if (controller.signal.aborted) {
          return;
        }
        setError("Failed to load staff session status");
      } finally {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    }

    loadStatus();

    return () => {
      controller.abort();
    };
  }, [router, t]);

  const handleSignOut = async () => {
    setIsSigningOut(true);
    try {
      await fetch("/api/auth/sign-out", {
        method: "POST",
      });
      router.replace("/staff/login");
    } catch {
      router.replace("/staff/login");
    }
  };

  if (isLoading) {
    return (
      <div className="w-full max-w-2xl mx-auto min-h-[300px] flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-brand-600" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div
        className="w-full max-w-md mx-auto p-6 bg-rose-50 border border-rose-200 rounded-2xl text-rose-800"
        dir={dir}
      >
        <div className="flex items-center space-x-3 rtl:space-x-reverse mb-3 font-semibold">
          <AlertTriangle className="w-6 h-6 text-rose-600" />
          <span>Access Restricted</span>
        </div>
        <p className="text-sm">{error || "Access Restricted"}</p>
        <button
          onClick={handleSignOut}
          className="mt-4 px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-sm font-medium transition-colors"
        >
          {t("staff.signOut")}
        </button>
      </div>
    );
  }

  return (
    <div className="w-full max-w-3xl mx-auto space-y-6" dir={dir}>
      {/* Header Banner */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-200/80 p-6 sm:p-8">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pb-6 border-b border-slate-100">
          <div className="flex items-center space-x-4 rtl:space-x-reverse">
            <div className="p-3.5 bg-brand-50 rounded-2xl text-brand-600">
              <ShieldCheck className="w-8 h-8" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-slate-900">{t("staff.portalTitle")}</h1>
              <p className="text-xs text-slate-500 mt-1">{t("staff.portalSubtitle")}</p>
            </div>
          </div>

          <button
            onClick={handleSignOut}
            disabled={isSigningOut}
            className="flex items-center space-x-2 rtl:space-x-reverse px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-medium rounded-xl text-sm transition-colors"
          >
            {isSigningOut ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <LogOut className="w-4 h-4" />
            )}
            <span>{t("staff.signOut")}</span>
          </button>
        </div>

        {/* Staff Identity Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-6">
          <div className="p-4 bg-slate-50 rounded-xl border border-slate-100 space-y-1">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center space-x-1.5 rtl:space-x-reverse">
              <User className="w-3.5 h-3.5" />
              <span>{t("staff.nameLabel")} / Email</span>
            </span>
            <p className="text-base font-semibold text-slate-900">{data.name}</p>
            <p className="text-xs text-slate-500 font-mono">{data.email}</p>
          </div>

          <div className="p-4 bg-slate-50 rounded-xl border border-slate-100 space-y-1">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center space-x-1.5 rtl:space-x-reverse">
              <Building2 className="w-3.5 h-3.5" />
              <span>{t("staff.departmentLabel")}</span>
            </span>
            <p className="text-base font-semibold text-slate-900">{data.department}</p>
            <p className="text-xs text-slate-500 font-mono">
              {t("staff.employeeNumberLabel")}: {data.employeeNumber}
            </p>
          </div>
        </div>

        {/* Security Assurance Badges */}
        <div className="mt-6 pt-6 border-t border-slate-100 space-y-3">
          <div className="flex items-center justify-between p-3.5 bg-emerald-50 border border-emerald-200/80 rounded-xl text-emerald-900 text-sm">
            <div className="flex items-center space-x-2.5 rtl:space-x-reverse">
              <BadgeCheck className="w-5 h-5 text-emerald-600 flex-shrink-0" />
              <div>
                <span className="font-semibold block">{t("staff.mfaStatusLabel")}</span>
                <span className="text-xs text-emerald-700">{t("staff.mfaEnforced")}</span>
              </div>
            </div>
            <span className="px-2.5 py-1 bg-emerald-100 font-mono text-xs font-bold rounded-lg text-emerald-800">
              ACTIVE
            </span>
          </div>

          <div className="flex items-center justify-between p-3.5 bg-slate-50 border border-slate-200/80 rounded-xl text-slate-800 text-sm">
            <div className="flex items-center space-x-2.5 rtl:space-x-reverse">
              <Lock className="w-5 h-5 text-slate-600 flex-shrink-0" />
              <div>
                <span className="font-semibold block">{t("staff.trustedDevicePolicy")}</span>
                <span className="text-xs text-slate-500">{t("staff.trustedDeviceEnforced")}</span>
              </div>
            </div>
            <span className="px-2.5 py-1 bg-slate-200 font-mono text-xs font-semibold rounded-lg text-slate-700">
              ZERO-BYPASS
            </span>
          </div>
        </div>

        {/* Onboarding Workflows Navigation */}
        <div className="mt-6 pt-6 border-t border-slate-100 space-y-4">
          <h2 className="text-xs font-bold text-slate-400 uppercase tracking-wider">
            {t("onboarding.nav.brand") || "Provider Onboarding"}
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Link
              href="/staff/providers"
              className="flex items-center justify-between p-4 rounded-xl border border-slate-200 hover:border-brand-500 hover:shadow-xs bg-white transition-all group"
            >
              <div className="flex items-center space-x-3 rtl:space-x-reverse">
                <div className="p-2 bg-slate-100 group-hover:bg-brand-50 rounded-lg text-slate-600 group-hover:text-brand-600 transition-colors">
                  <Building2 className="w-5 h-5" />
                </div>
                <div>
                  <span className="text-sm font-bold text-slate-900 block">
                    {t("onboarding.nav.directory") || "Provider Directory"}
                  </span>
                  <span className="text-xs text-slate-500">
                    Search and manage service workshops
                  </span>
                </div>
              </div>
              <span className="text-xs font-semibold text-brand-600">→</span>
            </Link>

            {(data.department === "SALES" || data.department === "ADMIN") && (
              <Link
                href="/staff/providers/new"
                className="flex items-center justify-between p-4 rounded-xl border border-slate-200 hover:border-brand-500 hover:shadow-xs bg-white transition-all group"
              >
                <div className="flex items-center space-x-3 rtl:space-x-reverse">
                  <div className="p-2 bg-slate-100 group-hover:bg-brand-50 rounded-lg text-slate-600 group-hover:text-brand-600 transition-colors">
                    <ShieldCheck className="w-5 h-5" />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-slate-900 block">
                      {t("onboarding.nav.newProvider") || "New Provider"}
                    </span>
                    <span className="text-xs text-slate-500">
                      Create and onboard workshop draft
                    </span>
                  </div>
                </div>
                <span className="text-xs font-semibold text-brand-600">→</span>
              </Link>
            )}

            {(data.department === "OPERATIONS" || data.department === "ADMIN") && (
              <Link
                href="/staff/ops/queue"
                className="flex items-center justify-between p-4 rounded-xl border border-slate-200 hover:border-brand-500 hover:shadow-xs bg-white transition-all group"
              >
                <div className="flex items-center space-x-3 rtl:space-x-reverse">
                  <div className="p-2 bg-slate-100 group-hover:bg-brand-50 rounded-lg text-slate-600 group-hover:text-brand-600 transition-colors">
                    <BadgeCheck className="w-5 h-5" />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-slate-900 block">
                      {t("onboarding.nav.opsQueue") || "Operations Queue"}
                    </span>
                    <span className="text-xs text-slate-500">
                      Review submissions & vet branches
                    </span>
                  </div>
                </div>
                <span className="text-xs font-semibold text-brand-600">→</span>
              </Link>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
