/**
 * Integer money arithmetic for commercial terms.
 *
 * Every amount is an integer count of minor units (piastres for EGP). Floating point
 * is never used: `0.1 + 0.2 !== 0.3` is not an acceptable property for a commission
 * receivable, and `docs/13` section 7 mandates strict integer arithmetic.
 *
 * Not to be confused with `src/domain/money.ts`, which serves the client-side showcase and
 * also handles formatting for display. This module is server-side and computes the figures
 * that are persisted onto a reservation snapshot.
 */

export const CURRENCY_EGP = "EGP";

/** Basis points in a whole unit: 10000 bps = 100%. */
export const BPS_DENOMINATOR = 10000n;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyError";
  }
}

function assertNonNegative(value: bigint, label: string): void {
  if (value < 0n) throw new MoneyError(`${label} must not be negative`);
}

/**
 * The saving a customer is promised: the gap between the branch's normal price and the
 * agreed discounted price. The caller is responsible for having validated that the
 * revision's customer price does not exceed its normal price; this throws if it does,
 * rather than silently returning a negative "discount".
 */
export function discountMinor(normalPriceMinor: bigint, customerPriceMinor: bigint): bigint {
  assertNonNegative(normalPriceMinor, "normalPriceMinor");
  assertNonNegative(customerPriceMinor, "customerPriceMinor");
  if (customerPriceMinor > normalPriceMinor) {
    throw new MoneyError("customerPriceMinor must not exceed normalPriceMinor");
  }
  return normalPriceMinor - customerPriceMinor;
}

/**
 * Commission owed on a basis amount at a rate in basis points.
 *
 * Rounding is HALF UP on the exact rational value, applied to the magnitude: a residue of
 * exactly half a piastre rounds away from zero. Inputs here are non-negative, so this is
 * equivalent to rounding up at the midpoint. The rule is stated explicitly because it
 * decides real money and must stay stable across releases — changing it would silently
 * alter every future accrual. Worked example: 9 600 piastres at 1000 bps (10%) is exactly
 * 960; 9 605 at 1000 bps is 960.5, which becomes 961.
 */
export function commissionMinor(basisAmountMinor: bigint, rateBps: number): bigint {
  assertNonNegative(basisAmountMinor, "basisAmountMinor");
  if (!Number.isInteger(rateBps)) throw new MoneyError("rateBps must be an integer");
  if (rateBps < 0 || rateBps > 10000) throw new MoneyError("rateBps must be between 0 and 10000");
  const numerator = basisAmountMinor * BigInt(rateBps) * 2n + BPS_DENOMINATOR;
  return numerator / (BPS_DENOMINATOR * 2n);
}

/**
 * The amount a commission rate applies to. `OfferCommissionBasis` currently has a single
 * member, but the basis is read rather than assumed so that adding a member to the enum
 * surfaces here as a type error instead of quietly charging the wrong figure.
 */
export function commissionBasisAmountMinor(
  basis: "DISCOUNTED_CUSTOMER_PRICE",
  amounts: { normalPriceMinor: bigint; customerPriceMinor: bigint }
): bigint {
  switch (basis) {
    case "DISCOUNTED_CUSTOMER_PRICE":
      return amounts.customerPriceMinor;
    default: {
      const exhaustive: never = basis;
      throw new MoneyError(`Unsupported commission basis: ${String(exhaustive)}`);
    }
  }
}

/**
 * Minor units to a figure a person reads, without ever constructing a float. The input is a
 * decimal string because it arrives from a JSON body that carries BigInt values as strings;
 * parsing it to a Number first is exactly the bug this avoids.
 */
export function formatMinorUnits(minor: string, currency: string, locale: "en" | "ar"): string {
  if (!/^-?\d+$/.test(minor)) throw new MoneyError("Minor units must be an integer string.");
  const negative = minor.startsWith("-");
  const digits = (negative ? minor.slice(1) : minor).padStart(3, "0");
  const whole = digits.slice(0, -2).replace(/^0+(?=\d)/, "");
  const fraction = digits.slice(-2);
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, locale === "ar" ? "٬" : ",");
  return `${negative ? "-" : ""}${grouped}${locale === "ar" ? "٫" : "."}${fraction} ${currency}`;
}

/**
 * A figure typed by a person, in major units, to the integer minor units an API is given.
 *
 * Returns null for anything that is not a plain positive amount, so a caller must decide what
 * to do rather than send a silently wrong number: this value is reconciled against cash a
 * customer handed over.
 */
export function parseMajorToMinor(input: string): string | null {
  const trimmed = input.trim();
  if (!/^\d{1,16}(\.\d{1,2})?$/.test(trimmed)) return null;
  const [whole, fraction = ""] = trimmed.split(".");
  const minor = `${whole}${fraction.padEnd(2, "0")}`.replace(/^0+(?=\d)/, "");
  return minor;
}
