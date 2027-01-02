import React from "react";
import type { Metadata } from "next";
import CustomerDiscoveryShell from "@/components/customer/discovery/CustomerDiscoveryShell";
import { ReservationsClient } from "@/components/customer/ReservationsClient";

export const metadata: Metadata = {
  title: "My Reservations | WaffarhaCars",
  description: "Your maintenance bookings, arrival pass, and confirmation code.",
  robots: { index: false, follow: false },
};

export default function ReservationsPage() {
  return (
    <CustomerDiscoveryShell>
      <ReservationsClient />
    </CustomerDiscoveryShell>
  );
}
