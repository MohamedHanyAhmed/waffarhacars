import type { Metadata } from "next";
import { CarsClient } from "@/components/customer/account/CarsClient";

export const metadata: Metadata = {
  title: "My cars | WaffarhaCars",
  description: "The cars you book services for.",
};

export default function CustomerCarsPage() {
  return <CarsClient />;
}
