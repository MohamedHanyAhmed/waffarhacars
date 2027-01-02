import type { Metadata } from "next";
import { BookingClient } from "@/components/customer/account/BookingClient";

export const metadata: Metadata = {
  title: "Book a service | WaffarhaCars",
  description: "Choose your car and a time.",
};

export default async function CustomerBookingPage({
  params,
}: {
  params: Promise<{ offerId: string }>;
}) {
  const { offerId } = await params;
  return <BookingClient offerId={offerId} />;
}
