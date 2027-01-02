"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useI18n } from "@/context/I18nContext";
import {
  AccountRequestError,
  addVehicle,
  isUncertain,
  loadMakes,
  loadModels,
  type CatalogEntry,
} from "@/lib/customer/account-client";
import { actionClass } from "@/components/customer/discovery/DiscoveryContent";
import { fieldClass, primaryClass, useCommandId } from "./AccountContent";

const OLDEST_MODEL_YEAR = 1980;
type Problem = "catalogFailed" | "addUncertain" | "garageFull" | "catalogChanged" | "addFailed";

export function AddCarForm({
  onAdded,
  onSignedOut,
}: {
  onAdded: (vehicleId: string) => Promise<void>;
  onSignedOut: () => void;
}) {
  const { t, locale } = useI18n();
  const name = (entry: CatalogEntry) => (locale === "ar" ? entry.nameAr : entry.nameEn);
  const command = useCommandId();
  const [makes, setMakes] = useState<CatalogEntry[] | null>(null);
  const [models, setModels] = useState<{ makeId: string; items: CatalogEntry[] } | null>(null);
  const [makeId, setMakeId] = useState("");
  const [modelId, setModelId] = useState("");
  const [year, setYear] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [saving, setSaving] = useState(false);
  // Next year's models are already on sale, and the server accepts them.
  const [newestYear] = useState(() => new Date().getFullYear() + 1);
  const currentModels = models?.makeId === makeId ? models.items : null;

  const readMakes = useCallback(async () => {
    try {
      const items = await loadMakes();
      setMakes(items);
      setProblem(null);
    } catch {
      setProblem("catalogFailed");
    }
  }, []);

  useEffect(() => {
    async function loadOnMount() {
      await readMakes();
    }
    void loadOnMount();
  }, [readMakes]);

  useEffect(() => {
    if (!makeId) return;
    let current = true;
    async function readModels() {
      try {
        const items = await loadModels(makeId);
        if (current) setModels({ makeId, items });
      } catch {
        if (!current) return;
        // Clearing the make lets the customer simply choose it again.
        setMakeId("");
        setProblem("catalogFailed");
      }
    }
    void readModels();
    return () => {
      current = false;
    };
  }, [makeId]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !makeId || !modelId || !year) return;
    setSaving(true);
    setProblem(null);
    const commandId = command.take(`${makeId}:${modelId}:${year}`);
    try {
      const vehicleId = await addVehicle({ commandId, makeId, modelId, modelYear: Number(year) });
      command.settle();
      setMakeId("");
      setModelId("");
      setYear("");
      await onAdded(vehicleId);
    } catch (error) {
      if (isUncertain(error)) {
        setProblem("addUncertain");
      } else {
        command.settle();
        const { status, code } = error as AccountRequestError;
        if (status === 401) onSignedOut();
        else if (code === "GARAGE_LIMIT_REACHED") setProblem("garageFull");
        else if (code === "CATALOG_INACTIVE") setProblem("catalogChanged");
        else setProblem("addFailed");
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="space-y-4" onSubmit={submit} data-testid="add-car-form">
      {problem && (
        <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
          {t(`customerAccount.${problem}`)}
        </p>
      )}
      {makes === null && problem === "catalogFailed" ? (
        <button type="button" className={actionClass} onClick={() => void readMakes()}>
          {t("customerAccount.retry")}
        </button>
      ) : makes === null ? (
        <p role="status">{t("customerAccount.loading")}</p>
      ) : makes.length === 0 ? (
        <p role="status">{t("customerAccount.catalogEmpty")}</p>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <label className="block space-y-1">
              <span className="font-semibold">{t("customerAccount.make")}</span>
              <select
                className={fieldClass}
                data-testid="car-make"
                required
                disabled={saving}
                value={makeId}
                onChange={(event) => {
                  setMakeId(event.target.value);
                  setModelId("");
                  setProblem(null);
                }}
              >
                <option value="">{t("customerAccount.choose")}</option>
                {makes.map((make) => (
                  <option key={make.id} value={make.id}>
                    {name(make)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block space-y-1">
              <span className="font-semibold">{t("customerAccount.model")}</span>
              <select
                className={fieldClass}
                data-testid="car-model"
                required
                disabled={saving || !currentModels}
                value={modelId}
                onChange={(event) => setModelId(event.target.value)}
              >
                <option value="">
                  {makeId && !currentModels
                    ? t("customerAccount.loading")
                    : t("customerAccount.choose")}
                </option>
                {(currentModels ?? []).map((model) => (
                  <option key={model.id} value={model.id}>
                    {name(model)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block space-y-1">
              <span className="font-semibold">{t("customerAccount.year")}</span>
              <select
                className={fieldClass}
                data-testid="car-year"
                required
                disabled={saving}
                value={year}
                onChange={(event) => setYear(event.target.value)}
              >
                <option value="">{t("customerAccount.choose")}</option>
                {Array.from({ length: newestYear - OLDEST_MODEL_YEAR + 1 }, (_, index) => (
                  <option key={index} value={newestYear - index}>
                    {newestYear - index}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="text-sm text-slate-600">{t("customerAccount.carNotListed")}</p>
          <button
            type="submit"
            className={primaryClass}
            data-testid="car-save"
            disabled={saving || !makeId || !modelId || !year}
          >
            {saving ? t("customerAccount.saving") : t("customerAccount.addCar")}
          </button>
        </>
      )}
    </form>
  );
}
