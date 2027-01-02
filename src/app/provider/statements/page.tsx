import React from "react";
import type { Metadata } from "next";
import { ProviderStatements } from "@/components/provider/ProviderStatements";

export const metadata: Metadata = {
  title: "Statements | WaffarhaCars",
  description: "Monthly commission statements for participating workshops.",
  robots: { index: false, follow: false },
};

export default function ProviderStatementsPage() {
  return (
    <div className="py-6">
      <ProviderStatements />
    </div>
  );
}
