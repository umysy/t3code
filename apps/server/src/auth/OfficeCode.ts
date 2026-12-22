// oxlint-disable-next-line effecttsgo/node-builtin-import -- TOTP uses Node HMAC-SHA-1 and constant-time comparison.
import * as NodeCrypto from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_MS = 30_000;
const MAX_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * 60_000;

export const decodeOfficeAuthenticatorSecret = (value: string): Uint8Array | undefined => {
  if (!/^[A-Z2-7]{32}$/.test(value)) return undefined;
  const secret = new Uint8Array(20);
  let bits = 0;
  let accumulator = 0;
  let offset = 0;
  for (const character of value) {
    accumulator = (accumulator << 5) | BASE32.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      secret[offset++] = (accumulator >>> bits) & 0xff;
    }
  }
  return secret;
};

const totpForStep = (secret: Uint8Array, step: number): string => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = NodeCrypto.createHmac("sha1", secret).update(counter).digest();
  const offset = digest[19]! & 0x0f;
  const value = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return value.toString().padStart(6, "0");
};

export const makeOfficeCodeVerifier = (secret: Uint8Array, startedAt: number) => {
  // Skip the startup step so a code accepted before a restart cannot be reused.
  let lastAcceptedStep = Math.floor(startedAt / STEP_MS);
  let windowStartedAt = startedAt;
  let attempts = 0;

  return (code: string, now: number): boolean => {
    const currentStep = Math.floor(now / STEP_MS);
    if (!/^\d{6}$/.test(code) || currentStep + 1 <= lastAcceptedStep || now < windowStartedAt) {
      return false;
    }
    if (now - windowStartedAt >= ATTEMPT_WINDOW_MS) {
      windowStartedAt = now;
      attempts = 0;
    }
    if (attempts >= MAX_ATTEMPTS) return false;
    attempts += 1;

    const codeBuffer = Buffer.from(code);
    // Accept the current step or either adjacent step (+/- 1 for mild phone clock skew),
    // while strictly advancing lastAcceptedStep so no step can ever be replayed.
    for (const candidateStep of [currentStep, currentStep - 1, currentStep + 1]) {
      if (candidateStep <= lastAcceptedStep) continue;
      const expected = totpForStep(secret, candidateStep);
      if (NodeCrypto.timingSafeEqual(codeBuffer, Buffer.from(expected))) {
        lastAcceptedStep = candidateStep;
        attempts = 0;
        return true;
      }
    }
    return false;
  };
};
