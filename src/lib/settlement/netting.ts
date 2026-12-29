/**
 * Netting a statement line, in a form that can be tested without a database.
 *
 * This exists because of a failure only CI could see: `SUM("amountMinor")` over a BigInt column
 * returns Postgres `numeric`, which arrives from a raw query as a Decimal or a string -- not a
 * BigInt. Comparing or subtracting it against a BigInt throws `TypeError: Cannot mix BigInt and
 * other types`, so the whole statement failed with a 500 and the arithmetic was never reached.
 *
 * Every amount is coerced through one door, and the coercion is unit-tested against each shape a
 * driver might hand back.
 */

/** Accepts whatever a driver returns for an integer column and gives back a BigInt. */
export function toMinorUnits(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (value === null || value === undefined) return 0n;
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw new Error(`NON_INTEGER_MINOR_UNITS: ${value}`);
    }
    return BigInt(value);
  }
  // Decimal, numeric-as-string, or anything else that stringifies to digits. A fractional
  // string would mean money had passed through a float somewhere, which must not pass quietly.
  const text = String(typeof value === "object" ? (value as object).toString() : value).trim();
  if (!/^-?\d+$/.test(text)) {
    throw new Error(`NON_INTEGER_MINOR_UNITS: ${text}`);
  }
  return BigInt(text);
}

export type NettedLine = {
  grossAmountMinor: bigint;
  adjustmentAmountMinor: bigint;
  netAmountMinor: bigint;
};

/**
 * One line's gross, credit and net.
 *
 * The credit is clamped to the charge: a credit can never exceed what was charged, but clamping
 * is cheaper than trusting that. Unclamped, one bad adjustment row would write a negative line
 * that the CHECK then refuses, failing the entire statement.
 */
export function netLine(grossValue: unknown, adjustmentValue: unknown): NettedLine {
  const grossAmountMinor = toMinorUnits(grossValue);
  const raw = toMinorUnits(adjustmentValue);
  const adjustmentAmountMinor = raw > grossAmountMinor ? grossAmountMinor : raw < 0n ? 0n : raw;
  return {
    grossAmountMinor,
    adjustmentAmountMinor,
    netAmountMinor: grossAmountMinor - adjustmentAmountMinor,
  };
}
