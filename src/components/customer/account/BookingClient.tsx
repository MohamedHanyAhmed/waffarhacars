"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useI18n } from "@/context/I18nContext";
import {
  AccountRequestError,
  createBooking,
  isUncertain,
  loadOfferMatch,
  loadVehicles,
  type CustomerVehicle,
  type OfferMatchStatus,
} from "@/lib/customer/account-client";
import {
  DiscoveryReadError,
  formatPublicDate,
  formatPublicMoney,
  loadPublicOffer,
  type PublicOffer,
} from "@/lib/customer/discovery-client";
import { listBookingDays, type BookingDay } from "@/lib/reservation/booking-window";
import { actionClass, panelClass } from "@/components/customer/discovery/DiscoveryContent";
import {
  AccountBlocked,
  fieldClass,
  primaryClass,
  useCommandId,
  type AccountBlock,
} from "./AccountContent";
import { AddCarForm } from "./AddCarForm";
import { blockFor } from "./CarsClient";

type View =
  | { kind: "loading" | "missing" | AccountBlock }
  | { kind: "ready"; offer: PublicOffer; vehicles: CustomerVehicle[]; days: BookingDay[] }
  | { kind: "booked"; offer: PublicOffer; startAt: string };

/** Refusals the customer can act on. Anything else shows the general message. */
const EXPLAINED = new Set([
  "VEHICLE_NOT_FOUND",
  "OFFER_NOT_FOUND",
  "OFFER_NOT_BOOKABLE",
  "BRANCH_UNAVAILABLE",
  "DUPLICATE_RESERVATION",
  "VEHICLE_ALREADY_BOOKED",
  "TOO_MANY_UPCOMING_BOOKINGS",
  "CAPACITY_EXHAUSTED",
  "BOOKING_NOT_SUPPORTED",
  "SCHEDULE_OUT_OF_RANGE",
  "OUTSIDE_OPENING_HOURS",
  "VEHICLE_NOT_COMPATIBLE",
  "RATE_LIMITED",
]);

function formatIn(iso: string, locale: "en" | "ar", options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat(locale === "ar" ? "ar-EG" : "en-EG", {
    timeZone: "Africa/Cairo",
    ...options,
  }).format(new Date(iso));
}

/** Whether the chosen car is covered. The booking itself checks again on the server. */
function useOfferMatch(vehicleId: string, offerId: string) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; status: OfferMatchStatus | "FAILED" }>();
  const key = `${vehicleId}:${offerId}:${attempt}`;
  useEffect(() => {
    if (!vehicleId) return;
    let current = true;
    async function check() {
      let status: OfferMatchStatus | "FAILED";
      try {
        status = await loadOfferMatch(vehicleId, offerId);
      } catch {
        status = "FAILED";
      }
      if (current) setResult({ key, status });
    }
    void check();
    return () => {
      current = false;
    };
  }, [key, vehicleId, offerId]);
  return {
    status: !vehicleId ? null : result?.key === key ? result.status : ("CHECKING" as const),
    retry: () => setAttempt((value) => value + 1),
  };
}

export function BookingClient({ offerId }: { offerId: string }) {
  const { t, locale } = useI18n();
  const ar = locale === "ar";
  const command = useCommandId();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [vehicleId, setVehicleId] = useState("");
  const [date, setDate] = useState("");
  const [startAt, setStartAt] = useState("");
  const [addingCar, setAddingCar] = useState(false);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const match = useOfferMatch(vehicleId, offerId);

  const load = useCallback(
    async (preferredVehicleId?: string) => {
      try {
        const [offer, vehicles] = await Promise.all([loadPublicOffer(offerId), loadVehicles()]);
        const days = listBookingDays(
          { ...offer, operatingHours: offer.branch.operatingHours },
          new Date()
        );
        setView({ kind: "ready", offer, vehicles, days });
        setVehicleId((chosen) => {
          const wanted = preferredVehicleId ?? chosen;
          if (vehicles.some((vehicle) => vehicle.id === wanted)) return wanted;
          return vehicles.length === 1 ? vehicles[0].id : "";
        });
        setDate("");
        setStartAt("");
        setAddingCar(false);
      } catch (error) {
        const missing =
          error instanceof DiscoveryReadError && (error.status === 404 || error.status === 400);
        setView({ kind: missing ? "missing" : blockFor(error) });
      }
    },
    [offerId]
  );

  useEffect(() => {
    async function loadOnMount() {
      await load();
    }
    void loadOnMount();
  }, [load]);

  const offerHref = `/customer/offers/${offerId}`;
  const back = (
    <Link href={offerHref} className={`${actionClass} inline-flex items-center`}>
      {t("customerAccount.backToOffer")}
    </Link>
  );

  if (view.kind === "loading") return <p role="status">{t("customerAccount.loading")}</p>;
  if (view.kind === "missing")
    return (
      <section className={`${panelClass} space-y-4`}>
        <p role="alert">{t("customerDiscovery.missing")}</p>
        <Link href="/customer/offers" className={`${actionClass} inline-flex items-center`}>
          {t("customerDiscovery.back")}
        </Link>
      </section>
    );
  if (view.kind === "booked")
    return (
      <section className={`${panelClass} space-y-4`} data-testid="booking-confirmed">
        <h1 className="text-2xl font-bold" role="status">
          {t("customerAccount.bookedTitle")}
        </h1>
        <p className="font-semibold">{ar ? view.offer.titleAr : view.offer.titleEn}</p>
        <p>
          <time dateTime={view.startAt}>{formatPublicDate(view.startAt, locale)}</time>{" "}
          {t("customerAccount.cairoTime")}
        </p>
        <p>
          {ar ? view.offer.branch.nameAr : view.offer.branch.nameEn} ·{" "}
          {ar ? view.offer.branch.streetAddressAr : view.offer.branch.streetAddressEn}
        </p>
        <p>{t("customerAccount.bookedNext")}</p>
        <Link href="/reservations" className={primaryClass}>
          {t("reservations.title")}
        </Link>
      </section>
    );
  if (view.kind !== "ready")
    return (
      <>
        {back}
        <AccountBlocked
          kind={view.kind}
          returnUrl={`${offerHref}/book`}
          retry={() => void load()}
        />
      </>
    );

  const { offer, vehicles, days } = view;
  const times = days.find((day) => day.date === date)?.startTimes ?? [];
  const canBook = match.status === "MATCH" && startAt !== "";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (sending || !canBook) return;
    setSending(true);
    setProblem(null);
    const commandId = command.take(`${vehicleId}:${startAt}`);
    try {
      await createBooking({
        commandId,
        offerId,
        customerVehicleId: vehicleId,
        scheduledStartAt: startAt,
      });
      command.settle();
      setView({ kind: "booked", offer, startAt });
    } catch (error) {
      if (isUncertain(error)) {
        setProblem("bookUncertain");
      } else {
        command.settle();
        const { status, code } = error as AccountRequestError;
        if (status === 401) setView({ kind: "signedOut" });
        else setProblem(EXPLAINED.has(code) ? `errors.${code}` : "bookFailed");
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      {back}
      <section className={`${panelClass} space-y-2`}>
        <h1 className="text-2xl font-bold">{t("customerAccount.bookTitle")}</h1>
        <p className="font-semibold">{ar ? offer.titleAr : offer.titleEn}</p>
        <p className="text-sm text-slate-600">
          {ar ? offer.branch.nameAr : offer.branch.nameEn} ·{" "}
          {ar ? offer.branch.streetAddressAr : offer.branch.streetAddressEn}
        </p>
        <p className="text-lg font-bold">
          <bdi>{formatPublicMoney(offer.customerPriceMinor, locale)}</bdi>
        </p>
        <p className="text-sm text-slate-600">{t("customerAccount.payAtBranch")}</p>
      </section>

      {offer.bookingRule === "CONTACT_TO_BOOK" ? (
        <p role="status" className={panelClass}>
          {t("customerAccount.errors.BOOKING_NOT_SUPPORTED")}
        </p>
      ) : (
        <>
          {/* Outside the booking form: a form cannot be nested inside another. */}
          {(vehicles.length === 0 || addingCar) && (
            <section className={`${panelClass} space-y-4`}>
              <h2 className="text-xl font-bold">{t("customerAccount.addTitle")}</h2>
              {vehicles.length === 0 && <p>{t("customerAccount.needCar")}</p>}
              <AddCarForm
                onAdded={(addedId) => load(addedId)}
                onSignedOut={() => setView({ kind: "signedOut" })}
              />
            </section>
          )}
          {vehicles.length > 0 && (
            <form
              className={`${panelClass} space-y-6`}
              onSubmit={submit}
              data-testid="booking-form"
            >
              <div className="space-y-3">
                <label className="block space-y-1">
                  <span className="font-semibold">{t("customerAccount.chooseCar")}</span>
                  <select
                    className={fieldClass}
                    data-testid="booking-car"
                    required
                    disabled={sending}
                    value={vehicleId}
                    onChange={(event) => {
                      setVehicleId(event.target.value);
                      setProblem(null);
                    }}
                  >
                    <option value="">{t("customerAccount.choose")}</option>
                    {vehicles.map((vehicle) => (
                      <option key={vehicle.id} value={vehicle.id}>
                        {ar ? vehicle.make.nameAr : vehicle.make.nameEn}{" "}
                        {ar ? vehicle.model.nameAr : vehicle.model.nameEn} {vehicle.modelYear}
                      </option>
                    ))}
                  </select>
                </label>
                {match.status && (
                  <p
                    role="status"
                    data-testid="booking-fit"
                    data-status={match.status}
                    className={match.status === "MATCH" ? "text-emerald-700" : "text-slate-700"}
                  >
                    {t(`customerAccount.fit${match.status}`)}
                  </p>
                )}
                {match.status === "FAILED" && (
                  <button type="button" className={actionClass} onClick={match.retry}>
                    {t("customerAccount.retry")}
                  </button>
                )}
                {!addingCar && (
                  <button
                    type="button"
                    className={actionClass}
                    disabled={sending}
                    onClick={() => setAddingCar(true)}
                  >
                    {t("customerAccount.addAnother")}
                  </button>
                )}
              </div>

              {days.length === 0 ? (
                <p role="status" data-testid="booking-no-times">
                  {t("customerAccount.noTimes")}
                </p>
              ) : (
                <div className="space-y-2">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="block space-y-1">
                      <span className="font-semibold">{t("customerAccount.chooseDay")}</span>
                      <select
                        className={fieldClass}
                        data-testid="booking-day"
                        required
                        disabled={sending}
                        value={date}
                        onChange={(event) => {
                          setDate(event.target.value);
                          setStartAt("");
                          setProblem(null);
                        }}
                      >
                        <option value="">{t("customerAccount.choose")}</option>
                        {days.map((day) => (
                          <option key={day.date} value={day.date}>
                            {formatIn(day.startTimes[0], locale, {
                              weekday: "long",
                              day: "numeric",
                              month: "long",
                            })}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block space-y-1">
                      <span className="font-semibold">{t("customerAccount.chooseTime")}</span>
                      <select
                        className={fieldClass}
                        data-testid="booking-time"
                        required
                        disabled={sending || !date}
                        value={startAt}
                        onChange={(event) => {
                          setStartAt(event.target.value);
                          setProblem(null);
                        }}
                      >
                        <option value="">{t("customerAccount.choose")}</option>
                        {times.map((time) => (
                          <option key={time} value={time}>
                            {formatIn(time, locale, { hour: "numeric", minute: "2-digit" })}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <p className="text-sm text-slate-600">{t("customerAccount.timesNote")}</p>
                </div>
              )}

              {problem && (
                <div
                  role="alert"
                  data-testid="booking-problem"
                  className="space-y-2 rounded-lg bg-rose-50 p-3 text-sm text-rose-800"
                >
                  <p>{t(`customerAccount.${problem}`)}</p>
                  {(problem === "bookUncertain" || problem === "errors.DUPLICATE_RESERVATION") && (
                    <Link href="/reservations" className="font-semibold underline">
                      {t("reservations.title")}
                    </Link>
                  )}
                </div>
              )}
              <button
                type="submit"
                className={primaryClass}
                data-testid="booking-submit"
                disabled={sending || !canBook}
              >
                {sending ? t("customerAccount.booking") : t("customerAccount.confirmBooking")}
              </button>
            </form>
          )}
        </>
      )}
    </>
  );
}
