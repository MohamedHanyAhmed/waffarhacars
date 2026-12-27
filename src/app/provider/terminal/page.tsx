import React from "react";
import type { Metadata } from "next";
import { TerminalClient } from "@/components/provider/TerminalClient";

export const metadata: Metadata = {
  title: "Workshop Terminal | WaffarhaCars",
  description:
    "Reception terminal for participating workshops: check in arrivals and close visits.",
  robots: { index: false, follow: false },
};

export default function ProviderTerminalPage() {
  return (
    <div className="py-6">
      <TerminalClient />
    </div>
  );
}
