import { expect, it } from "@effect/vitest";

import { decodeTotpKey, encodeTotpKey, matchingTotpSteps } from "./totp.ts";

const RFC_KEY = new TextEncoder().encode("12345678901234567890");

it("reads the codes RFC 6238 publishes, allowing one step of clock skew", () => {
  // Appendix B, SHA-1 rows, cut to the six digits authenticator apps show.
  for (const [seconds, code] of [
    [59, "287082"],
    [1_111_111_109, "081804"],
    [1_234_567_890, "005924"],
    [20_000_000_000, "353130"],
  ] as const) {
    const step = Math.floor(seconds / 30);
    for (const skew of [-30, 0, 30]) {
      expect(matchingTotpSteps(RFC_KEY, code, (seconds + skew) * 1_000)).toEqual([step]);
    }
    for (const skew of [-60, 60]) {
      expect(matchingTotpSteps(RFC_KEY, code, (seconds + skew) * 1_000)).toEqual([]);
    }
  }
});

it("writes keys the way authenticator apps read them", () => {
  expect(encodeTotpKey(RFC_KEY)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  expect(decodeTotpKey("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ")).toEqual(RFC_KEY);
  expect(decodeTotpKey("GEZDGNBVGY3TQOJQ")).toBeUndefined();
});
