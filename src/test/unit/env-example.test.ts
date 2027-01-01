import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "dotenv";
import { describe, expect, it } from "vitest";
import { validateServerEnv } from "@/lib/env";

describe(".env.example", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const example = parse(readFileSync(path.join(root, ".env.example")));

  it("works unedited for a first local run", () => {
    const env = validateServerEnv(example);

    // What seed:dev insists on before it will build anything.
    expect(env.APP_DATA_BACKEND).toBe("postgres");
    expect(env.OFFER_PUBLICATION_ENABLED).toBe(true);
    expect(env.OFFER_PUBLICATION_PILOT_CLUSTER).toBe("NASR_CITY_HELIOPOLIS");
    expect(env.OFFER_EVIDENCE_PACKET_REPOSITORY_READY).toBe(true);
  });

  it("points at the database that db:test:up starts", () => {
    const compose = readFileSync(path.join(root, "docker-compose.test.yml"), "utf8");
    const setting = (name: string) => compose.match(new RegExp(`${name}: (\\S+)`))?.[1];

    for (const url of [example.DATABASE_URL, example.DATABASE_DIRECT_URL].map((u) => new URL(u))) {
      expect(url.username).toBe(setting("POSTGRES_USER"));
      expect(url.password).toBe(setting("POSTGRES_PASSWORD"));
      expect(url.pathname.slice(1)).toBe(setting("POSTGRES_DB"));
    }
  });
});
