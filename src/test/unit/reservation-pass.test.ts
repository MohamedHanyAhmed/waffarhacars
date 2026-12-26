import { describe, expect, it } from "vitest";
import {
  FALLBACK_CODE_ALPHABET,
  FALLBACK_CODE_LENGTH,
  PASS_VALID_FROM_OFFSET_MINUTES,
  PASS_VALID_UNTIL_OFFSET_MINUTES,
  digestsMatch,
  generateFallbackCode,
  generatePassToken,
  hashFallbackCode,
  hashPassToken,
  parsePassPayload,
  passPayload,
  passValidityWindow,
} from "@/lib/reservation/pass";

const SECRET = "unit-test-pass-secret-not-a-real-key";

describe("Fallback code alphabet", () => {
  it("excludes the characters workshop staff transcribe wrongly", () => {
    for (const ambiguous of ["0", "O", "1", "I"]) {
      expect(FALLBACK_CODE_ALPHABET).not.toContain(ambiguous);
    }
  });

  it("has no repeated symbols", () => {
    expect(new Set(FALLBACK_CODE_ALPHABET).size).toBe(FALLBACK_CODE_ALPHABET.length);
  });

  it("generates codes of the declared length drawn only from the alphabet", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      const code = generateFallbackCode();
      expect(code).toHaveLength(FALLBACK_CODE_LENGTH);
      for (const char of code) expect(FALLBACK_CODE_ALPHABET).toContain(char);
      seen.add(code);
    }
    // Not a statistical test, only a guard against a constant or near-constant generator.
    expect(seen.size).toBeGreaterThan(400);
  });
});

describe("Pass token", () => {
  it("is 128 bits encoded URL-safely", () => {
    const token = generatePassToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(Buffer.from(token, "base64url")).toHaveLength(16);
  });

  it("is hashed with unkeyed sha256 so a leaked secret cannot unmask stored passes", () => {
    expect(hashPassToken("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });

  it("does not repeat across many draws", () => {
    const tokens = new Set(Array.from({ length: 500 }, () => generatePassToken()));
    expect(tokens.size).toBe(500);
  });
});

describe("Pass payload", () => {
  it("is a versioned non-URL scheme, so a bearer token never lands in an access log", () => {
    const payload = passPayload("TOKEN");
    expect(payload).toBe("wcpass:v1:TOKEN");
    expect(payload).not.toMatch(/^https?:/);
  });

  it("round-trips a token", () => {
    const token = generatePassToken();
    expect(parsePassPayload(passPayload(token))).toBe(token);
  });

  it("rejects anything that is not a v1 pass payload", () => {
    expect(parsePassPayload("https://waffarhacars.com/p/TOKEN")).toBeNull();
    expect(parsePassPayload("wcpass:v2:TOKEN")).toBeNull();
    expect(parsePassPayload("wcpass:v1:")).toBeNull();
    expect(parsePassPayload("")).toBeNull();
  });
});

describe("Fallback code hashing", () => {
  const base = { code: "ABC234", reservationId: "r-1", branchId: "b-1", secret: SECRET };

  it("binds the digest to the reservation and the branch", () => {
    const here = hashFallbackCode(base);
    expect(hashFallbackCode({ ...base, reservationId: "r-2" })).not.toBe(here);
    // The same code presented at a different workshop must not verify.
    expect(hashFallbackCode({ ...base, branchId: "b-2" })).not.toBe(here);
  });

  it("separates key versions so a rotated secret yields a different digest", () => {
    expect(hashFallbackCode({ ...base, keyVersion: 2 })).not.toBe(
      hashFallbackCode({ ...base, keyVersion: 1 })
    );
  });

  it("is case-insensitive, since staff retype the code by hand", () => {
    expect(hashFallbackCode({ ...base, code: "abc234" })).toBe(hashFallbackCode(base));
  });

  it("depends on the secret", () => {
    expect(hashFallbackCode({ ...base, secret: "another-secret-entirely" })).not.toBe(
      hashFallbackCode(base)
    );
  });

  it("produces a hex digest of sha256 width", () => {
    expect(hashFallbackCode(base)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("digestsMatch", () => {
  it("accepts identical digests and rejects differing ones", () => {
    const digest = hashFallbackCode({
      code: "ABC234",
      reservationId: "r-1",
      branchId: "b-1",
      secret: SECRET,
    });
    expect(digestsMatch(digest, digest)).toBe(true);
    expect(digestsMatch(digest, digest.replace(/.$/, "0"))).toBe(false);
  });

  it("rejects a length mismatch without throwing", () => {
    expect(digestsMatch("abcd", "abc")).toBe(false);
  });
});

describe("Pass validity window", () => {
  it("opens before the appointment and closes after it, per docs/13 section 6", () => {
    const start = new Date("2027-01-05T09:00:00.000Z");
    const end = new Date("2027-01-05T10:30:00.000Z");
    const { validFrom, validUntil } = passValidityWindow(start, end);
    expect(validFrom.toISOString()).toBe("2027-01-05T08:30:00.000Z");
    expect(validUntil.toISOString()).toBe("2027-01-05T11:30:00.000Z");
    expect((start.getTime() - validFrom.getTime()) / 60000).toBe(PASS_VALID_FROM_OFFSET_MINUTES);
    expect((validUntil.getTime() - end.getTime()) / 60000).toBe(PASS_VALID_UNTIL_OFFSET_MINUTES);
  });

  it("always yields a window that opens before it closes", () => {
    const start = new Date("2027-01-05T09:00:00.000Z");
    const { validFrom, validUntil } = passValidityWindow(start, start);
    expect(validUntil.getTime()).toBeGreaterThan(validFrom.getTime());
  });
});
