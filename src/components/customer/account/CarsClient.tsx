"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useI18n } from "@/context/I18nContext";
import {
  AccountRequestError,
  isUncertain,
  loadVehicles,
  removeVehicle,
  signOut,
  type CustomerVehicle,
} from "@/lib/customer/account-client";
import { actionClass, panelClass } from "@/components/customer/discovery/DiscoveryContent";
import { AccountBlocked, useCommandId, type AccountBlock } from "./AccountContent";
import { AddCarForm } from "./AddCarForm";

type View = { kind: "loading" | AccountBlock } | { kind: "ready"; vehicles: CustomerVehicle[] };
type Problem = "removeUncertain" | "removeChanged" | "removeFailed" | "signOutFailed";

export function blockFor(error: unknown): AccountBlock {
  if (error instanceof AccountRequestError && error.status === 401) return "signedOut";
  if (error instanceof AccountRequestError && error.status === 403) return "notCustomer";
  return "unavailable";
}

export function CarsClient() {
  const { t, locale } = useI18n();
  const ar = locale === "ar";
  const router = useRouter();
  const command = useCommandId();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);

  const load = useCallback(async () => {
    try {
      const vehicles = await loadVehicles();
      setView({ kind: "ready", vehicles });
    } catch (error) {
      setView({ kind: blockFor(error) });
    }
  }, []);

  useEffect(() => {
    async function loadOnMount() {
      await load();
    }
    void loadOnMount();
  }, [load]);

  const remove = async (vehicle: CustomerVehicle) => {
    setBusy(true);
    setProblem(null);
    const commandId = command.take(`${vehicle.id}:${vehicle.version}`);
    try {
      await removeVehicle(vehicle.id, { commandId, expectedVersion: vehicle.version });
      command.settle();
      setConfirming(null);
      await load();
    } catch (error) {
      if (isUncertain(error)) {
        setProblem("removeUncertain");
      } else {
        command.settle();
        setConfirming(null);
        const changed = (error as AccountRequestError).status === 409;
        setProblem(changed ? "removeChanged" : "removeFailed");
        await load();
      }
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await signOut();
      router.replace("/customer/offers");
    } catch {
      setProblem("signOutFailed");
      setBusy(false);
    }
  };

  if (view.kind === "loading") return <p role="status">{t("customerAccount.loading")}</p>;
  if (view.kind !== "ready")
    return <AccountBlocked kind={view.kind} returnUrl="/customer/cars" retry={() => void load()} />;

  return (
    <>
      <h1 className="text-2xl font-bold">{t("customerAccount.carsTitle")}</h1>
      {problem && (
        <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
          {t(`customerAccount.${problem}`)}
        </p>
      )}
      {view.vehicles.length === 0 ? (
        <p data-testid="cars-empty">{t("customerAccount.carsEmpty")}</p>
      ) : (
        <ul className="space-y-3">
          {view.vehicles.map((vehicle) => (
            <li key={vehicle.id} className={`${panelClass} space-y-3`} data-testid="car-card">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="font-semibold">
                  {ar ? vehicle.make.nameAr : vehicle.make.nameEn}{" "}
                  {ar ? vehicle.model.nameAr : vehicle.model.nameEn}{" "}
                  <bdi dir="ltr">{vehicle.modelYear}</bdi>
                </p>
                {confirming !== vehicle.id && (
                  <button
                    type="button"
                    className={actionClass}
                    data-testid="car-remove"
                    disabled={busy}
                    onClick={() => setConfirming(vehicle.id)}
                  >
                    {t("customerAccount.remove")}
                  </button>
                )}
              </div>
              {!vehicle.catalogAvailable && (
                <p className="text-sm text-slate-600">{t("customerAccount.carUnavailable")}</p>
              )}
              {confirming === vehicle.id && (
                <div className="space-y-3 rounded-lg bg-slate-50 p-3">
                  <p>{t("customerAccount.removeQuestion")}</p>
                  <div className="flex flex-wrap gap-3">
                    <button
                      type="button"
                      className={`${actionClass} text-rose-700`}
                      data-testid="car-remove-confirm"
                      disabled={busy}
                      onClick={() => void remove(vehicle)}
                    >
                      {t("customerAccount.removeConfirm")}
                    </button>
                    <button
                      type="button"
                      className={actionClass}
                      disabled={busy}
                      onClick={() => setConfirming(null)}
                    >
                      {t("customerAccount.keepCar")}
                    </button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <section className={`${panelClass} space-y-4`}>
        <h2 className="text-xl font-bold">{t("customerAccount.addTitle")}</h2>
        <AddCarForm onAdded={load} onSignedOut={() => setView({ kind: "signedOut" })} />
      </section>
      <button
        type="button"
        className={actionClass}
        data-testid="sign-out"
        disabled={busy}
        onClick={() => void leave()}
      >
        {t("customerAccount.signOut")}
      </button>
    </>
  );
}
