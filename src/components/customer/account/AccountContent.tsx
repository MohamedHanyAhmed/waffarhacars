"use client";

import { useRef } from "react";
import Link from "next/link";
import { useI18n } from "@/context/I18nContext";
import { actionClass, panelClass } from "@/components/customer/discovery/DiscoveryContent";

export const primaryClass =
  "inline-flex min-h-11 items-center justify-center rounded-lg bg-brand-600 px-5 py-2 font-semibold text-white disabled:opacity-50";
export const fieldClass =
  "min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 disabled:opacity-50";

/**
 * The command ID for a change, kept while its outcome is unknown.
 *
 * Trying the same change again reuses the ID, so the server answers with what it already did.
 * A different change, or one that has had a definite answer, gets a new ID.
 */
export function useCommandId() {
  const held = useRef<{ key: string; id: string } | null>(null);
  return {
    take(key: string): string {
      if (held.current?.key !== key) held.current = { key, id: crypto.randomUUID() };
      return held.current.id;
    },
    settle() {
      held.current = null;
    },
  };
}

export type AccountBlock = "signedOut" | "notCustomer" | "unavailable";

/** Why a signed-in page cannot be shown, and the way forward. */
export function AccountBlocked({
  kind,
  returnUrl,
  retry,
}: {
  kind: AccountBlock;
  returnUrl: string;
  retry: () => void;
}) {
  const { t } = useI18n();
  return (
    <section className={`${panelClass} space-y-4`} data-testid={`account-${kind}`}>
      <p role="status">{t(`customerAccount.${kind}`)}</p>
      {kind === "unavailable" ? (
        <button type="button" className={actionClass} onClick={retry}>
          {t("customerAccount.retry")}
        </button>
      ) : (
        <Link
          className={primaryClass}
          href={`/auth/login?returnUrl=${encodeURIComponent(returnUrl)}`}
        >
          {t("customerAccount.signIn")}
        </Link>
      )}
    </section>
  );
}
