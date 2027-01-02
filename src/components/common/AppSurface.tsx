"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { DemoStateProvider } from "@/context/DemoStateContext";
import { DemoBanner } from "./DemoBanner";
import { LocalizedFooter } from "./LocalizedFooter";

/** Customer reads never mount the showcase repository or simulated navigation. */
export default function AppSurface({
  children,
  showcaseEnabled = true,
}: {
  children: ReactNode;
  /**
   * False under APP_RUNTIME_PROFILE=production. The showcase navigation advertises
   * demo-only portals (/ops/approvals, /sales/new-offer, /provider/check-in) that
   * the middleware then 404s, and the demo state provider has no business being
   * mounted around production surfaces, so neither is rendered.
   */
  showcaseEnabled?: boolean;
}) {
  const pathname = usePathname();
  if (!pathname) return null;
  // These bring their own customer header and footer.
  if (["/customer", "/reservations"].some((p) => pathname === p || pathname.startsWith(`${p}/`)))
    return children;
  if (!showcaseEnabled) {
    return (
      <>
        <main className="mx-auto w-full max-w-7xl flex-1 p-4 sm:p-6 lg:p-8">{children}</main>
        <LocalizedFooter />
      </>
    );
  }
  return (
    <DemoStateProvider>
      <DemoBanner />
      <main className="mx-auto w-full max-w-7xl flex-1 p-4 sm:p-6 lg:p-8">{children}</main>
      <LocalizedFooter />
    </DemoStateProvider>
  );
}
