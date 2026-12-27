import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * `$queryRaw` deserializes every column of the returned row, and Prisma has no mapping for
 * PostgreSQL's `void`, so calling a void-returning function through it takes the lock and
 * then fails on the way back with P2010 — a 500 whose query Postgres logged as a success.
 *
 * This cost two CI rounds to find once. The rule is cheap to check statically, so it is
 * checked here rather than paid for again in an integration run: a void-returning function
 * is invoked with `$executeRaw`, or through `$queryRaw` with its result coerced to a
 * supported type (`... IS NULL AS locked`), as the fitment services do.
 */
const VOID_RETURNING = [
  "pg_advisory_lock",
  "pg_advisory_xact_lock",
  "pg_advisory_unlock_all",
  "pg_sleep",
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      return entry === "generated" ? [] : sourceFiles(path);
    }
    return path.endsWith(".ts") && !path.endsWith(".d.ts") ? [path] : [];
  });
}

describe("Raw query safety: void-returning PostgreSQL functions", () => {
  it("never invokes a void-returning function through $queryRaw without coercing its result", () => {
    const offenders: string[] = [];

    for (const file of sourceFiles(join(process.cwd(), "src", "lib"))) {
      const source = readFileSync(file, "utf8");
      // Each $queryRaw call, up to the closing backtick of its template.
      for (const call of source.matchAll(/\$queryRaw(?:<[^`]*?>)?\s*`([^`]*)`/gs)) {
        const sql = call[1];
        const fn = VOID_RETURNING.find((name) => sql.includes(`${name}(`));
        if (!fn) continue;
        // A coercing alias gives the row a column Prisma can deserialize.
        if (/\bAS\s+"?\w+"?/i.test(sql)) continue;
        offenders.push(`${file.replace(process.cwd(), "").replace(/\\/g, "/")}: ${fn}`);
      }
    }

    expect(offenders).toEqual([]);
  });

  it("recognises the shapes it is meant to separate", () => {
    const bare = "SELECT pg_advisory_xact_lock(hashtextextended('k', 0))";
    const coerced = "SELECT pg_advisory_xact_lock(hashtext('a'), hashtext('b')) IS NULL AS locked";

    expect(VOID_RETURNING.some((name) => bare.includes(`${name}(`))).toBe(true);
    expect(/\bAS\s+"?\w+"?/i.test(bare)).toBe(false);
    expect(/\bAS\s+"?\w+"?/i.test(coerced)).toBe(true);
  });
});
