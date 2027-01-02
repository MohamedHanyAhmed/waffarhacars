import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("Client IP resolution", () => {
  it("is never read from a forwarding header directly by a route", () => {
    // The caller writes the leftmost X-Forwarded-For entry, so a route trusting it lets anyone
    // choose the address the audit trail records. resolveClientIpFromHeaders is the only reader.
    const app = path.resolve(import.meta.dirname, "../../app");
    const offenders = readdirSync(app, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) =>
        /x-forwarded-for|x-real-ip/i.test(readFileSync(path.join(app, file), "utf8"))
      );

    expect(offenders).toEqual([]);
  });
});
