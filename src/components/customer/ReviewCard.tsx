"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/context/I18nContext";
import { CheckCircle2, Loader2, ShieldCheck, Star } from "lucide-react";

type OwnReview = {
  verifiedReviewId: string;
  rating: number;
  priceHonored: boolean;
  scopeHonored: boolean;
  comment: string | null;
  submittedAt: string;
  isHidden: boolean;
};

type ReviewState = {
  canReview: boolean;
  refusedBecause: string | null;
  secondsLeft: number;
  review: OwnReview | null;
};

/**
 * The customer's review of a completed visit.
 *
 * The two tick-boxes are the point, not the stars: they are the two promises this platform makes
 * -- a locked price and an agreed scope -- and they are what gets published, because a tick-box
 * needs no moderation. The comment is kept but not shown to shoppers.
 */
export function ReviewCard({ reservationId }: { reservationId: string }) {
  const { t, dir } = useI18n();

  const [state, setState] = useState<ReviewState | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [rating, setRating] = useState(5);
  const [priceHonored, setPriceHonored] = useState(true);
  const [scopeHonored, setScopeHonored] = useState(true);
  const [comment, setComment] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTrigger, setRefreshTrigger] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;

    async function executeLoad() {
      try {
        const res = await fetch(`/api/v1/reservations/${reservationId}/review`, {
          signal,
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (!res.ok) return;
        setState(await res.json());
      } catch {
        // A review panel that cannot load must not break the booking card around it: the pass
        // and the confirmation code matter more than this does.
      } finally {
        if (!signal.aborted) setIsLoading(false);
      }
    }

    executeLoad();
    return () => controller.abort();
  }, [reservationId, refreshTrigger]);

  const submit = useCallback(async () => {
    setIsSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/reservations/${reservationId}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          rating,
          priceHonored,
          scopeHonored,
          comment: comment.trim() ? comment.trim() : null,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.message || t("reservations.review.failed"));
        // Whatever the refusal, what is on screen is stale -- the window may have closed, or a
        // review may already exist. The error is kept; only the state is reloaded.
        setRefreshTrigger((previous) => previous + 1);
        return;
      }
      setRefreshTrigger((previous) => previous + 1);
    } catch {
      setError(t("reservations.review.failed"));
    } finally {
      setIsSaving(false);
    }
  }, [comment, priceHonored, rating, reservationId, scopeHonored, t]);

  if (isLoading || !state) return null;

  // Already reviewed: read it back, including a review operations has hidden. The author always
  // sees their own words; only the published summary drops them.
  if (state.review) {
    const review = state.review;
    return (
      <div
        className="rounded-2xl border border-emerald-200 bg-emerald-50/50 p-4 space-y-3 text-start"
        data-testid="review-submitted"
        dir={dir}
      >
        <div className="flex items-center gap-2 text-emerald-800">
          <ShieldCheck className="w-5 h-5 text-emerald-600" />
          <h4 className="font-bold text-sm">{t("reservations.review.submittedTitle")}</h4>
        </div>
        <div className="flex items-center gap-1" data-testid="review-stars">
          {[1, 2, 3, 4, 5].map((star) => (
            <Star
              key={star}
              aria-hidden
              className={`w-4 h-4 ${star <= review.rating ? "fill-amber-400 text-amber-400" : "text-slate-300"}`}
            />
          ))}
          <span className="sr-only">{review.rating}</span>
        </div>
        {review.comment && (
          <p className="text-xs text-slate-700 italic" data-testid="review-comment">
            &ldquo;{review.comment}&rdquo;
          </p>
        )}
        <div className="pt-2 border-t border-emerald-200/60 flex flex-wrap gap-3 text-[11px] font-medium text-emerald-800">
          {review.priceHonored && <span>✓ {t("reservations.review.priceHonored")}</span>}
          {review.scopeHonored && <span>✓ {t("reservations.review.scopeHonored")}</span>}
        </div>
        {review.isHidden && (
          <p className="text-[11px] text-amber-800" data-testid="review-hidden-notice">
            {t("reservations.review.hiddenNotice")}
          </p>
        )}
      </div>
    );
  }

  // Not reviewable: say why, rather than offer a form that will be refused.
  if (!state.canReview) {
    return (
      <p className="text-xs text-slate-500" data-testid="review-unavailable" dir={dir}>
        {state.refusedBecause === "REVIEW_WINDOW_CLOSED"
          ? t("reservations.review.windowClosed")
          : state.refusedBecause === "WORKS_AT_PROVIDER"
            ? t("reservations.review.worksThere")
            : t("reservations.review.notYet")}
      </p>
    );
  }

  const daysLeft = Math.ceil(state.secondsLeft / 86_400);

  return (
    <div
      className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3 text-start"
      data-testid="review-form"
      dir={dir}
    >
      <div>
        <h4 className="font-bold text-sm text-slate-900">{t("reservations.review.title")}</h4>
        <p className="text-[11px] text-slate-500 mt-0.5" data-testid="review-days-left">
          {t("reservations.review.daysLeft").replace("{days}", String(daysLeft))}
        </p>
      </div>

      <div
        className="flex items-center gap-1"
        role="group"
        aria-label={t("reservations.review.ratingLabel")}
      >
        {[1, 2, 3, 4, 5].map((star) => (
          <button
            key={star}
            type="button"
            onClick={() => setRating(star)}
            aria-label={`${star}`}
            aria-pressed={star === rating}
            data-testid={`review-star-${star}`}
            className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"
          >
            <Star
              className={`w-6 h-6 ${star <= rating ? "fill-amber-400 text-amber-400" : "text-slate-300"}`}
            />
          </button>
        ))}
      </div>

      <label className="flex items-start gap-2 text-xs text-slate-700">
        <input
          type="checkbox"
          checked={priceHonored}
          onChange={(event) => setPriceHonored(event.target.checked)}
          data-testid="review-price-honored"
          className="mt-0.5"
        />
        <span>{t("reservations.review.priceHonoredPrompt")}</span>
      </label>

      <label className="flex items-start gap-2 text-xs text-slate-700">
        <input
          type="checkbox"
          checked={scopeHonored}
          onChange={(event) => setScopeHonored(event.target.checked)}
          data-testid="review-scope-honored"
          className="mt-0.5"
        />
        <span>{t("reservations.review.scopeHonoredPrompt")}</span>
      </label>

      <textarea
        value={comment}
        onChange={(event) => setComment(event.target.value)}
        maxLength={2000}
        rows={3}
        placeholder={t("reservations.review.commentPlaceholder")}
        data-testid="review-comment-input"
        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs"
      />
      <p className="text-[11px] text-slate-500">{t("reservations.review.commentPrivacy")}</p>

      <button
        type="button"
        onClick={submit}
        disabled={isSaving}
        data-testid="review-submit"
        className="w-full rounded-lg bg-brand-600 px-4 py-2 text-sm font-bold text-white hover:bg-brand-700 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"
      >
        {isSaving ? (
          <Loader2 className="w-4 h-4 animate-spin mx-auto" />
        ) : (
          <span className="flex items-center justify-center gap-1.5">
            <CheckCircle2 className="w-4 h-4" />
            <span>{t("reservations.review.submit")}</span>
          </span>
        )}
      </button>

      {error && (
        <p className="text-xs text-rose-700" data-testid="review-error">
          {error}
        </p>
      )}
    </div>
  );
}
