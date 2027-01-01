/**
 * How many cars a branch takes at the same time. At least one: a branch that should take none
 * is paused, which also hides its offers rather than letting customers meet a full calendar.
 */
export const BRANCH_CAPACITY_MIN = 1;
export const BRANCH_CAPACITY_MAX = 50;

export function isValidBranchCapacity(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= BRANCH_CAPACITY_MIN &&
    value <= BRANCH_CAPACITY_MAX
  );
}
