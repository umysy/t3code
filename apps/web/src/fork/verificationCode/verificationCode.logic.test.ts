import { VerificationCodeDeviceId } from "@t3tools/contracts/fork/verificationCode";
import { describe, expect, it } from "vite-plus/test";

import { authenticatorUri, codeDigits, needsCodeByDefault } from "./verificationCode.logic";

describe("authenticatorUri", () => {
  it("names the host, whatever characters its name has", () => {
    const uri = new URL(authenticatorUri("Home: PC & 服务器", "ABCDEFGH234567"));
    expect(uri.protocol).toBe("otpauth:");
    expect(uri.href).toContain("//totp/T3%20Code:Home%3A%20PC%20%26%20");
    expect(decodeURIComponent(uri.pathname)).toMatch(/T3 Code:Home: PC & 服务器$/u);
    expect(Object.fromEntries(uri.searchParams)).toEqual({
      secret: "ABCDEFGH234567",
      issuer: "T3 Code",
      algorithm: "SHA1",
      digits: "6",
      period: "30",
    });
  });
});

describe("codeDigits", () => {
  it.each([
    ["123 456", "123456"],
    ["123456789", "123456"],
    ["12a", "12"],
  ])("reads %s as %s", (typed, code) => {
    expect(codeDigits(typed)).toBe(code);
  });
});

describe("needsCodeByDefault", () => {
  it.each([
    ["mobile", false, false],
    ["tablet", false, false],
    ["desktop", false, true],
    ["unknown", false, true],
    ["bot", true, true],
  ] as const)("%s (linked: %s) needs a code: %s", (deviceType, linkedEnvironment, expected) => {
    expect(
      needsCodeByDefault({
        id: VerificationCodeDeviceId.make("device"),
        client: { deviceType },
        linkedEnvironment,
        codeRequired: false,
        stopped: false,
        wrongCodes: 0,
      }),
    ).toBe(expected);
  });
});
